/**
 * Server-side video thumbnail extraction using FFmpeg.
 * Extracts a single frame at 1 second (or 10% of duration) as a JPEG buffer.
 * Used as a fallback when the client cannot generate a thumbnail (e.g., H.265/HEVC).
 */
import ffmpeg from "fluent-ffmpeg";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { nanoid } from "nanoid";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// Use bundled ffmpeg binary from @ffmpeg-installer/ffmpeg when available,
// otherwise fall back to system ffmpeg (e.g., Railway Nixpacks).
function setFfmpegPath(): void {
  if (process.env.FFMPEG_PATH) {
    ffmpeg.setFfmpegPath(process.env.FFMPEG_PATH);
    return;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
    if (ffmpegInstaller?.path && fs.existsSync(ffmpegInstaller.path)) {
      ffmpeg.setFfmpegPath(ffmpegInstaller.path);
      console.log("[VideoThumbnail] Using bundled ffmpeg:", ffmpegInstaller.path);
      return;
    }
  } catch {
    // @ffmpeg-installer/ffmpeg not available — fall through to system ffmpeg
  }
  console.log("[VideoThumbnail] Using system ffmpeg");
}

setFfmpegPath();

// Kill timed-out decoders; a Promise timeout alone leaves FFmpeg running.
async function renderFrame(source: string, outputPath: string, seek: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const command = ffmpeg(source);
    if (/^https?:\/\//i.test(source)) {
      command.inputOptions(["-rw_timeout", "10000000"]);
    }
    const timer = setTimeout(() => {
      command.kill("SIGKILL");
      reject(new Error("Video thumbnail extraction timed out"));
    }, 20_000);
    command.seekInput(seek).frames(1)
      .outputOptions(["-map", "0:v:0", "-an", "-threads", "1", "-vf", "scale=480:-2", "-q:v", "3", "-y"])
      .output(outputPath)
      .on("end", () => { clearTimeout(timer); resolve(); })
      .on("error", (error) => { clearTimeout(timer); reject(error); })
      .run();
  });
}

async function extractFrame(source: string, outputPath: string, seek: number): Promise<Buffer> {
  try {
    await renderFrame(source, outputPath, seek);
    const frame = fs.readFileSync(outputPath);
    if (frame.length === 0) throw new Error("Empty video frame");
    return frame;
  } catch (error) {
    if (seek <= 0) throw error;
    try { fs.unlinkSync(outputPath); } catch { /* no partial output */ }
    await renderFrame(source, outputPath, 0);
    const frame = fs.readFileSync(outputPath);
    if (frame.length === 0) throw new Error("Empty video frame");
    return frame;
  }
}

/**
 * Extract a thumbnail frame from a video URL directly (no download needed).
 * FFmpeg fetches only the bytes it needs via HTTP range requests.
 *
 * @param videoUrl    - Public URL of the video
 * @param seekSeconds - Timestamp in seconds to capture (default: 1)
 * @returns JPEG buffer, or null if extraction fails
 */
export async function extractVideoThumbnailFromUrl(
  videoUrl: string,
  seekSeconds = 1
): Promise<Buffer | null> {
  const uniqueId = nanoid(12);
  const tempDir = os.tmpdir();
  const outputPath = path.join(tempDir, `vthumb_out_${uniqueId}.jpg`);

  try {
    return await extractFrame(videoUrl, outputPath, seekSeconds);
  } catch (err) {
    console.error("[VideoThumbnail] Failed to extract thumbnail from URL:", err);
    return null;
  } finally {
    try { fs.unlinkSync(outputPath); } catch { /* ignore */ }
  }
}

/**
 * Extract a thumbnail frame from a video buffer.
 * Writes the buffer to a temp file, runs ffmpeg, reads the output JPEG, then cleans up.
 *
 * @param videoBuffer - Raw video file bytes
 * @param mimeType    - MIME type of the video (e.g. "video/mp4")
 * @param seekSeconds - Timestamp in seconds to capture (default: 1)
 * @returns JPEG buffer, or null if extraction fails
 */
export async function extractVideoThumbnail(
  videoBuffer: Buffer,
  mimeType: string,
  seekSeconds = 1
): Promise<Buffer | null> {
  const ext = mimeType.includes("quicktime") ? ".mov"
    : mimeType.includes("webm") ? ".webm"
    : mimeType.includes("avi") ? ".avi"
    : ".mp4";

  const uniqueId = nanoid(12);
  const tempDir = os.tmpdir();
  const inputPath = path.join(tempDir, `vthumb_in_${uniqueId}${ext}`);
  const outputPath = path.join(tempDir, `vthumb_out_${uniqueId}.jpg`);

  try {
    // Write video to temp file
    fs.writeFileSync(inputPath, videoBuffer);

    return await extractFrame(inputPath, outputPath, seekSeconds);
  } catch (err) {
    console.error("[VideoThumbnail] Failed to extract thumbnail:", err);
    return null;
  } finally {
    // Clean up temp files
    try { fs.unlinkSync(inputPath); } catch { /* ignore */ }
    try { fs.unlinkSync(outputPath); } catch { /* ignore */ }
  }
}
