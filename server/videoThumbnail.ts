/**
 * Server-side video thumbnails from a local file or trusted HTTP(S) URL.
 * Main video frames exclude attached cover art. If decoding fails (e.g. HEVC),
 * an explicitly identified attached MJPEG cover can still provide a thumbnail.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { nanoid } from "nanoid";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

/** Prefer Railway's current system binary over the old optional bundled binary. */
function getFfmpegPath(): string {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  for (const directory of (process.env.PATH || "").split(path.delimiter)) {
    const candidate = path.join(directory || ".", "ffmpeg");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* continue searching PATH */ }
  }
  try {
    // ESM-safe optional dependency lookup, only if system ffmpeg is absent.
    const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
    if (ffmpegInstaller?.path && fs.existsSync(ffmpegInstaller.path)) return ffmpegInstaller.path;
  } catch { /* optional installer not available */ }
  return "ffmpeg";
}

function run(binary: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // execFile never invokes a shell; timeout kills the child rather than merely
    // rejecting a racing Promise. Do not expose errors containing signed URLs.
    execFile(binary, args, { timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
      (error, stdout) => error
        ? reject(new Error("Video thumbnail command failed or timed out"))
        : resolve(stdout));
  });
}

async function renderFrame(source: string, outputPath: string, seek: number, coverIndex?: number): Promise<void> {
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];
  if (/^https?:\/\//i.test(source)) args.push("-rw_timeout", "10000000");
  // -threads before -i bounds the decoder, not just the JPEG encoder.
  args.push("-threads", "1");
  if (coverIndex === undefined && seek > 0) args.push("-ss", String(seek));
  args.push("-i", source, "-map", coverIndex === undefined ? "0:V:0" : `0:${coverIndex}`,
    "-frames:v", "1", "-an", "-sn", "-dn", "-threads", "1",
    "-filter_threads", "1", "-filter_complex_threads", "1",
    "-vf", "scale=480:-2", "-c:v", "mjpeg", "-q:v", "3", outputPath);
  await run(getFfmpegPath(), args, 20_000);
}

async function attachedMjpegIndex(source: string): Promise<number | null> {
  const args = ["-v", "error", "-rw_timeout", "10000000", "-threads", "1",
    "-show_entries", "stream=index,codec_type,codec_name:stream_disposition=attached_pic",
    "-of", "json", source];
  const output = await run(process.env.FFPROBE_PATH || "ffprobe", args, 10_000);
  const probe = JSON.parse(output);
  const stream = (Array.isArray(probe?.streams) ? probe.streams : []).find((candidate: any) =>
    candidate.codec_type === "video" && candidate.codec_name === "mjpeg" &&
    Number(candidate.disposition?.attached_pic) === 1 && Number.isInteger(candidate.index) && candidate.index >= 0);
  return stream?.index ?? null;
}

function readFrame(outputPath: string): Buffer {
  const frame = fs.readFileSync(outputPath);
  if (frame.length === 0) throw new Error("Empty video frame");
  return frame;
}

function removePartialFrame(outputPath: string): void {
  try { fs.unlinkSync(outputPath); } catch { /* no partial output */ }
}

async function extractFrame(source: string, outputPath: string, seek: number): Promise<Buffer> {
  const localOrUrl = /^file:\/\//i.test(source) ? fileURLToPath(source) : source;
  const safeSeek = Number.isFinite(seek) && seek > 0 ? seek : 0;
  for (const timestamp of safeSeek > 0 ? [safeSeek, 0] : [0]) {
    try {
      await renderFrame(localOrUrl, outputPath, timestamp);
      return readFrame(outputPath);
    } catch { removePartialFrame(outputPath); }
  }
  // A cover is a fallback thumbnail only, never the stream used for codec
  // detection or conversion. This also works when a Main10 decoder fails.
  const coverIndex = await attachedMjpegIndex(localOrUrl);
  if (coverIndex === null) throw new Error("No decodable video frame or attached MJPEG cover");
  await renderFrame(localOrUrl, outputPath, 0, coverIndex);
  return readFrame(outputPath);
}

/**
 * Extract a JPEG thumbnail from a local file path or trusted HTTP(S) video URL.
 * For remote sources FFmpeg can use HTTP range requests; callers that already
 * downloaded an original/conversion should pass its local path to avoid reads.
 * The legacy export name remains unchanged for existing callers.
 *
 * @param source      - Local video path, file URL, or trusted video URL
 * @param seekSeconds - Timestamp in seconds to capture (default: 1)
 * @returns JPEG buffer, or null if all extraction attempts fail
 */
export async function extractVideoThumbnailFromUrl(
  source: string,
  seekSeconds = 1,
): Promise<Buffer | null> {
  const uniqueId = nanoid(12);
  const outputPath = path.join(os.tmpdir(), `vthumb_out_${uniqueId}.jpg`);
  try {
    return await extractFrame(source, outputPath, seekSeconds);
  } catch {
    console.warn("[VideoThumbnail] No decodable video frame or attached MJPEG cover");
    return null;
  } finally {
    removePartialFrame(outputPath);
  }
}

/** Extract a JPEG thumbnail from a video buffer; prefer local paths for large videos. */
export async function extractVideoThumbnail(
  videoBuffer: Buffer,
  mimeType: string,
  seekSeconds = 1,
): Promise<Buffer | null> {
  const ext = mimeType.includes("quicktime") ? ".mov"
    : mimeType.includes("webm") ? ".webm"
    : mimeType.includes("avi") ? ".avi"
    : ".mp4";
  const uniqueId = nanoid(12);
  const inputPath = path.join(os.tmpdir(), `vthumb_in_${uniqueId}${ext}`);
  const outputPath = path.join(os.tmpdir(), `vthumb_out_${uniqueId}.jpg`);
  try {
    fs.writeFileSync(inputPath, videoBuffer);
    return await extractFrame(inputPath, outputPath, seekSeconds);
  } catch {
    console.warn("[VideoThumbnail] No decodable video frame or attached MJPEG cover");
    return null;
  } finally {
    try { fs.unlinkSync(inputPath); } catch { /* ignore */ }
    removePartialFrame(outputPath);
  }
}
