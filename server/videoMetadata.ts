/** Video metadata from ffprobe and ExifTool; never infer codec or GPS from a filename. */
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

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

function run(binary: string, args: string[], timeout: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout, signal, killSignal: "SIGKILL", maxBuffer: 2 * 1024 * 1024 },
      (error, stdout) => {
        // execFile errors include the entire command, potentially a private signed URL.
        if (error) {
          const safeError = new Error(signal?.aborted
            ? "Video metadata operation aborted"
            : "Video metadata command failed or timed out");
          if (signal?.aborted) safeError.name = "AbortError";
          reject(safeError);
        } else {
          resolve(stdout);
        }
      });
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
    return b > 0 && Number.isFinite(a) && a > 0 ? a / b : null;
  }
  const result = number(value);
  return result !== null && result > 0 ? result : null;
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
  // Codec must come exclusively from the main ffprobe video stream, not tags.
}

async function readLocalEmbeddedTags(localPath: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const output = await run(process.env.EXIFTOOL_PATH || "exiftool", [
    "-json", "-n", "-ee", "-api", "LargeFileSupport=1", "-api", "QuickTimeUTC=1",
    "-GPSLatitude", "-GPSLongitude", "-GPSLatitudeRef", "-GPSLongitudeRef",
    "-GPSAltitude", "-GPSAltitudeRef", "-GPSCoordinates", "-AbsoluteAltitude",
    "-Make", "-Model", "-CameraModelName", "-CameraModel", "-DateTimeOriginal",
    "-CreationDate", "-CreateDate", "-Duration", "-ImageWidth", "-ImageHeight",
    "-VideoFrameRate", "-CompressorID", localPath,
  ], 15_000, signal);
  const parsed = JSON.parse(output);
  return parsed[0] || {};
}

/** Read local files directly; stream remote files to bounded temporary disk, not RAM. */
async function readEmbeddedTags(source: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  if (!/^https?:\/\//i.test(source)) {
    const localPath = /^file:\/\//i.test(source) ? fileURLToPath(source) : resolve(source);
    return readLocalEmbeddedTags(localPath, signal);
  }
  const dir = await mkdtemp(join(tmpdir(), "mapit-video-metadata-"));
  const localPath = join(dir, "source.mp4");
  // Timed DJI telemetry needs file bytes. Cap this optional remote deep scan.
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
    return await readLocalEmbeddedTags(localPath, signal);
  } finally {
    clearTimeout(timer);
    controller.abort();
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Quick ffprobe-only inspection of a local file or trusted HTTP(S) URL.
 * The first non-attached video stream matches ffmpeg's 0:V:0 mapping. Probe
 * failure, missing main video, or an unknown codec throws: never guess H.264.
 * The optional signal lets conversion workers cancel output verification.
 */
export async function probeVideoMetadata(source: string, signal?: AbortSignal): Promise<VideoMetadata> {
  let probe: any;
  try {
    const input = /^https?:\/\//i.test(source) ? source
      : /^file:\/\//i.test(source) ? fileURLToPath(source) : resolve(source);
    const output = await run(process.env.FFPROBE_PATH || "ffprobe", [
      "-v", "error", "-rw_timeout", "10000000", "-threads", "1",
      "-show_format", "-show_streams", "-of", "json", input,
    ], 20_000, signal);
    probe = JSON.parse(output);
  } catch {
    const error = new Error(signal?.aborted
      ? "Video probe aborted"
      : "Video probe failed; check FFPROBE_PATH and source access");
    if (signal?.aborted) error.name = "AbortError";
    throw error;
  }
  const streams: any[] = Array.isArray(probe?.streams) ? probe.streams : [];
  const video = streams.find(stream => stream.codec_type === "video" &&
    !number(stream.disposition?.attached_pic));
  if (!video) throw new Error("Video probe failed: no main video stream (attached pictures are not video)");
  const codec = text(video.codec_name)?.toLowerCase();
  if (!codec || codec === "unknown") throw new Error("Video probe failed: main video codec is unknown");
  const result: VideoMetadata = {
    latitude: null, longitude: null, altitude: null, capturedAt: null,
    cameraMake: null, cameraModel: null,
    duration: number(video.duration) ?? number(probe.format?.duration), resolution: null,
    frameRate: rate(video.avg_frame_rate) ?? rate(video.r_frame_rate), videoCodec: codec,
    originalWidth: number(video.width), originalHeight: number(video.height), warnings: [],
  };
  applyTags(result, probe.format?.tags || {});
  applyTags(result, video.tags || {});
  // Do not let an attached cover's timestamps or dimensions describe the video.
  for (const stream of streams) {
    if (!number(stream.disposition?.attached_pic)) applyTags(result, stream.tags || {});
  }
  if (result.originalWidth && result.originalHeight) result.resolution = `${result.originalWidth}x${result.originalHeight}`;
  return result;
}

/** Quick codec probe followed by optional embedded DJI/QuickTime telemetry. */
export async function extractVideoMetadata(source: string, signal?: AbortSignal): Promise<VideoMetadata> {
  const result = await probeVideoMetadata(source, signal);
  // ExifTool reads DJI's embedded/protobuf telemetry that ffprobe does not expose.
  // A worker's already-downloaded original always gets this scan before conversion;
  // remote callers avoid a full download when ffprobe supplied the required tags.
  if (!/^https?:\/\//i.test(source) || result.latitude === null || result.cameraModel === null || result.capturedAt === null) {
    try {
      applyTags(result, await readEmbeddedTags(source, signal));
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : "";
      // Only expose our fixed byte-limit warnings, never raw tool/fetch errors.
      result.warnings.push(message === "Embedded telemetry scan skipped: video exceeds configured byte limit" ||
        message === "Embedded telemetry scan exceeded byte limit"
        ? message : "Embedded telemetry unavailable (scan failed or timed out)");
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
