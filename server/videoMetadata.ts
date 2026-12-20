/** Video metadata from ffprobe and ExifTool; never infer GPS from a filename. */
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface VideoMetadata {
  latitude: number | null;
  longitude: number | null;
  altitude: number | null;
  capturedAt: string | null;
  cameraMake: string | null;
  cameraModel: string | null;
  duration: number | null;
  resolution: string | null;
  frameRate: number | null;
  videoCodec: string | null;
  originalWidth: number | null;
  originalHeight: number | null;
  warnings: string[];
}

function run(binary: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

function number(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 100) : null;
}

function date(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/^(\d{4}):(\d{2}):(\d{2})/, "$1-$2-$3");
  const parsed = new Date(normalized);
  // Empty QuickTime timestamps commonly resolve to the 1904 epoch.
  return Number.isFinite(parsed.getTime()) && parsed.getUTCFullYear() >= 1970
    ? parsed.toISOString() : null;
}

function rate(value: unknown): number | null {
  if (typeof value === "string" && value.includes("/")) {
    const [a, b] = value.split("/").map(Number);
    return b > 0 && Number.isFinite(a) ? a / b : null;
  }
  return number(value);
}

function applyTags(result: VideoMetadata, tags: Record<string, unknown>): void {
  const normalized = new Map(Object.entries(tags).map(([key, value]) =>
    [key.toLowerCase().replace(/[^a-z0-9]/g, ""), value]));
  const get = (...keys: string[]) => keys.map(key => normalized.get(key)).find(v => v !== undefined);
  let lat = number(get("gpslatitude", "latitude"));
  let lon = number(get("gpslongitude", "longitude"));
  if (String(get("gpslatituderef") || "").toUpperCase() === "S" && lat !== null) lat = -Math.abs(lat);
  if (String(get("gpslongituderef") || "").toUpperCase() === "W" && lon !== null) lon = -Math.abs(lon);
  let alt = number(get("gpsaltitude", "absolutealtitude", "altitude"));
  if (number(get("gpsaltituderef")) === 1 && alt !== null) alt = -Math.abs(alt);
  // QuickTime stores position as signed ISO 6709 coordinates (+lat-lon+alt/).
  const location = get("comapplequicktimelocationiso6709", "location", "locationeng", "gpscoordinates");
  if (typeof location === "string") {
    const match = location.match(/^\s*([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?\/?\s*$/);
    if (match) {
      lat ??= number(match[1]);
      lon ??= number(match[2]);
      alt ??= number(match[3]);
    }
  }
  // Only accept a complete, valid pair, never one coordinate from another tag group.
  if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
    result.latitude ??= lat;
    result.longitude ??= lon;
  }
  result.altitude ??= alt;
  result.capturedAt ??= date(get("datetimeoriginal", "creationdate", "creationtime", "createdate", "comapplequicktimecreationdate"));
  result.cameraMake ??= text(get("make", "cameramake", "comapplequicktimemake"));
  result.cameraModel ??= text(get("model", "cameramodel", "cameramodelname", "comapplequicktimemodel"));
  result.duration ??= number(get("duration"));
  result.frameRate ??= rate(get("videoframerate", "framerate"));
  result.originalWidth ??= number(get("imagewidth", "sourceimagewidth"));
  result.originalHeight ??= number(get("imageheight", "sourceimageheight"));
  result.videoCodec ??= text(get("compressorid", "videocodec"));
}

/** Stream to temporary disk, never buffer a multi-GB video in Railway memory. */
async function readEmbeddedTags(source: string): Promise<Record<string, unknown>> {
  const dir = await mkdtemp(join(tmpdir(), "mapit-video-metadata-"));
  const localPath = join(dir, "source.mp4");
  // Timed DJI telemetry needs file bytes. Cap this optional deep scan; ffprobe and
  // range-based thumbnails still work for larger files or a slow connection.
  const configured = Number(process.env.VIDEO_METADATA_MAX_BYTES);
  const limit = Number.isFinite(configured) && configured > 0 ? configured : 1024 * 1024 * 1024;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(source, { signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`Video metadata read HTTP ${response.status}`);
    const contentLength = Number(response.headers.get("content-length"));
    if (contentLength > limit) {
      await response.body.cancel();
      throw new Error("Embedded telemetry scan skipped: video exceeds configured byte limit");
    }
    let bytes = 0;
    const guard = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        callback(bytes > limit ? new Error("Embedded telemetry scan exceeded byte limit") : null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as any), guard, createWriteStream(localPath), { signal: controller.signal });
    clearTimeout(timer);
    const output = await run(process.env.EXIFTOOL_PATH || "exiftool", [
      "-json", "-n", "-ee", "-api", "LargeFileSupport=1", "-api", "QuickTimeUTC=1",
      "-GPSLatitude", "-GPSLongitude", "-GPSLatitudeRef", "-GPSLongitudeRef",
      "-GPSAltitude", "-GPSAltitudeRef", "-GPSCoordinates", "-AbsoluteAltitude",
      "-Make", "-Model", "-CameraModelName", "-CameraModel", "-DateTimeOriginal",
      "-CreationDate", "-CreateDate", "-Duration", "-ImageWidth", "-ImageHeight",
      "-VideoFrameRate", "-CompressorID", localPath,
    ], 15_000);
    const parsed = JSON.parse(output);
    return parsed[0] || {};
  } finally {
    clearTimeout(timer);
    controller.abort();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function extractVideoMetadata(source: string): Promise<VideoMetadata> {
  const result: VideoMetadata = {
    latitude: null, longitude: null, altitude: null, capturedAt: null,
    cameraMake: null, cameraModel: null, duration: null, resolution: null,
    frameRate: null, videoCodec: null, originalWidth: null, originalHeight: null, warnings: [],
  };
  try {
    const output = await run(process.env.FFPROBE_PATH || "ffprobe", [
      "-v", "error", "-rw_timeout", "10000000", "-show_format", "-show_streams", "-of", "json", source,
    ], 20_000);
    const probe = JSON.parse(output);
    const video = probe.streams?.find((stream: any) => stream.codec_type === "video");
    if (video) {
      result.duration = number(video.duration) ?? number(probe.format?.duration);
      result.originalWidth = number(video.width);
      result.originalHeight = number(video.height);
      result.frameRate = rate(video.avg_frame_rate) ?? rate(video.r_frame_rate);
      result.videoCodec = text(video.codec_name);
    }
    applyTags(result, probe.format?.tags || {});
    for (const stream of probe.streams || []) applyTags(result, stream.tags || {});
  } catch (error) {
    result.warnings.push("Video probe failed; check FFPROBE_PATH and source access");
    console.error("[VideoMetadata] ffprobe failed:", error);
  }
  // ExifTool reads DJI's embedded/protobuf telemetry that ffprobe does not expose.
  if (result.latitude === null || result.cameraModel === null || result.capturedAt === null) {
    try {
      applyTags(result, await readEmbeddedTags(source));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.warnings.push(message.includes("byte limit") ? message : "Embedded telemetry unavailable (scan failed or timed out)");
      console.warn("[VideoMetadata] Embedded telemetry scan:", message);
    }
  }
  if (result.originalWidth && result.originalHeight) result.resolution = `${result.originalWidth}x${result.originalHeight}`;
  return result;
}

/** Persist into existing media columns; coordinates stay nullable when absent. */
export function videoMetadataFields(metadata: VideoMetadata) {
  const decimal = (value: number | null, digits: number, max: number) =>
    value !== null && Number.isFinite(value) && Math.abs(value) < max ? value.toFixed(digits) : null;
  return {
    latitude: metadata.latitude !== null ? String(metadata.latitude) : null,
    longitude: metadata.longitude !== null ? String(metadata.longitude) : null,
    altitude: decimal(metadata.altitude, 2, 100_000_000),
    capturedAt: metadata.capturedAt,
    cameraMake: metadata.cameraMake,
    cameraModel: metadata.cameraModel,
    duration: decimal(metadata.duration, 2, 100_000_000),
    resolution: metadata.resolution,
    frameRate: decimal(metadata.frameRate, 2, 1000),
    videoCodec: metadata.videoCodec?.slice(0, 50) ?? null,
    originalWidth: metadata.originalWidth,
    originalHeight: metadata.originalHeight,
    metadata: { videoMetadataSource: "ffprobe/exiftool", warnings: metadata.warnings },
  };
}
