import { spawn } from "node:child_process";
import { rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { probeVideoMetadata } from "./videoMetadata";

const TRANSCODE_TIMEOUT_MS = 30 * 60 * 1000;
const STDERR_LIMIT = 16 * 1024;

/** Coordinates/time must be extracted from the retained original, before conversion. */
export interface VideoTranscodeOptions {
  signal?: AbortSignal;
  latitude?: number | null;
  longitude?: number | null;
  altitude?: number | null;
  capturedAt?: string | null;
}

function abortError(): Error {
  const error = new Error("Video conversion aborted");
  error.name = "AbortError";
  return error;
}

function transcodeThreads(): number {
  const configured = Number(process.env.VIDEO_TRANSCODE_THREADS ?? NaN);
  return Number.isFinite(configured)
    ? Math.min(4, Math.max(1, Math.floor(configured))) : 2;
}

function sanitizeStderr(value: string, source: string): string {
  // Tool errors can contain full HTTP requests or signed input URLs. Never
  // propagate the source, query strings, authorization headers or control codes.
  return value.split(source).join("[video source]")
    .replace(/https?:\/\/[^\s'"<>]+/gi, "[redacted URL]")
    .replace(/\?[^\s'"<>]*/g, "?[redacted query]")
    .replace(/\b(?:X-Amz-[\w-]+|signature|token|credential)=[^\s&'"<>]*/gi, "[redacted credential]")
    .replace(/(?:authorization|cookie|set-cookie)\s*:[^\r\n]*/gi, "[redacted header]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim().slice(-4096);
}

function metadataArgs(options: VideoTranscodeOptions): string[] {
  const args: string[] = [];
  const { latitude, longitude, altitude, capturedAt } = options;
  if (typeof latitude === "number" && Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
      typeof longitude === "number" && Number.isFinite(longitude) && Math.abs(longitude) <= 180) {
    const coordinate = (value: number, integerDigits: number, decimals: number): string =>
      `${value < 0 ? "-" : "+"}${Math.abs(value).toFixed(decimals).padStart(integerDigits + decimals + 1, "0")}`;
    const elevation = typeof altitude === "number" && Number.isFinite(altitude)
      ? coordinate(altitude, 1, 2) : "";
    const location = `${coordinate(latitude, 2, 6)}${coordinate(longitude, 3, 6)}${elevation}/`;
    // use_metadata_tags keeps these ISO 6709 keys in MP4's QuickTime metadata,
    // including Apple's standard key; no timed DJI/data track is fabricated.
    for (const key of ["location", "location-eng", "com.apple.quicktime.location.ISO6709"]) {
      args.push("-metadata", `${key}=${location}`);
    }
  }
  if (capturedAt) {
    const captured = new Date(capturedAt);
    if (Number.isFinite(captured.getTime()) && captured.getUTCFullYear() >= 1970) {
      args.push("-metadata", `creation_time=${captured.toISOString()}`,
        "-metadata", `com.apple.quicktime.creationdate=${captured.toISOString()}`);
    }
  }
  return args;
}

async function runTranscode(source: string, outputPath: string, options: VideoTranscodeOptions): Promise<void> {
  if (options.signal?.aborted) throw abortError();
  const threads = String(transcodeThreads());
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];
  if (/^https?:\/\//i.test(source)) args.push("-rw_timeout", "10000000");
  args.push(
    "-threads", threads, "-i", source,
    // Capital V excludes attached pictures. Only existing first audio is mapped.
    "-map", "0:V:0", "-map", "0:a:0?", "-map_metadata", "0", "-map_chapters", "-1",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p",
    "-tag:v", "avc1", "-threads", threads, "-filter_threads", "1", "-filter_complex_threads", "1",
    // Do not scale or set -r: preserve source dimensions and frame timestamps.
    "-fps_mode", "passthrough", "-c:a", "aac", "-b:a", "192k",
    ...metadataArgs(options), "-movflags", "+faststart+use_metadata_tags", "-f", "mp4", outputPath,
  );
  await new Promise<void>((accept, reject) => {
    const child = spawn(process.env.FFMPEG_PATH || "ffmpeg", args, {
      shell: false, stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let pendingLine = "";
    let droppingLine = false;
    const retainLine = (line: string) => {
      const safeLine = sanitizeStderr(line, source);
      stderr = `${stderr}\n${safeLine}`.slice(-STDERR_LIMIT);
    };
    let failure: Error | undefined;
    let settled = false;
    const stop = (error: Error) => {
      failure ??= error;
      // Settle on close, not merely on a Promise timeout: no orphan decoder.
      child.kill("SIGKILL");
    };
    const onAbort = () => stop(abortError());
    const timer = setTimeout(() => stop(new Error("Video conversion timed out after 30 minutes")), TRANSCODE_TIMEOUT_MS);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error); else accept();
    };
    child.stderr?.on("data", (chunk: Buffer) => {
      // Assemble bounded full lines so URL redaction survives chunk boundaries.
      // Drop overlong lines entirely rather than retaining a signed URL's tail.
      const lines = chunk.toString("utf8").split(/\r?\n/);
      for (let index = 0; index < lines.length; index++) {
        if (!droppingLine) {
          if (pendingLine.length + lines[index].length > STDERR_LIMIT) {
            pendingLine = "";
            droppingLine = true;
          } else {
            pendingLine += lines[index];
          }
        }
        if (index < lines.length - 1) {
          if (!droppingLine) retainLine(pendingLine);
          pendingLine = "";
          droppingLine = false;
        }
      }
    });
    child.once("error", () => finish(failure ?? new Error("Could not start video converter; check FFMPEG_PATH")));
    child.once("close", (code, signal) => {
      if (failure) return finish(failure);
      if (code !== 0) {
        if (pendingLine && !droppingLine) retainLine(pendingLine);
        const detail = sanitizeStderr(stderr, source);
        return finish(new Error(`Video conversion failed (${signal || `exit ${code}`})${detail ? `: ${detail}` : ""}`));
      }
      finish();
    });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    // Handle an abort between the pre-spawn check and installing the listener.
    if (options.signal?.aborted) onAbort();
  });
}

/**
 * Convert a trusted local file (preferred) or URL into a browser-compatible MP4.
 * Requires system ffmpeg/ffprobe (FFMPEG_PATH / FFPROBE_PATH override them).
 * The input is never modified. Invalid/partial output is removed on failure.
 * Pass an AbortSignal directly, or options with signal and original GPS/time.
 * Workers may pass (source, outputPath, signal, originalMetadata).
 * GPS/time are written as static MP4 metadata; DJI timed telemetry stays in the
 * original file and is not copied as an incompatible browser data track.
 */
export async function transcodeVideoToH264(
  source: string,
  outputPath: string,
  optionsOrSignal?: VideoTranscodeOptions | AbortSignal,
  originalMetadata?: Omit<VideoTranscodeOptions, "signal">,
): Promise<void> {
  const inputOptions: VideoTranscodeOptions = optionsOrSignal && "aborted" in optionsOrSignal
    ? { signal: optionsOrSignal } : optionsOrSignal || {};
  const options: VideoTranscodeOptions = { ...inputOptions, ...originalMetadata };
  if (options.signal?.aborted) throw abortError();
  const inputPath = /^file:\/\//i.test(source) ? fileURLToPath(source) : source;
  const isRemote = /^https?:\/\//i.test(inputPath);
  if (!isRemote && resolve(inputPath) === resolve(outputPath)) {
    throw new Error("Video conversion output must not overwrite the original");
  }
  if (!isRemote) {
    // Also reject symlink/hardlink aliases before starting or cleaning output.
    const [inputFile, outputFile] = await Promise.all([
      stat(inputPath).catch(() => null), stat(outputPath).catch(() => null),
    ]);
    if (inputFile && outputFile && inputFile.dev === outputFile.dev && inputFile.ino === outputFile.ino) {
      throw new Error("Video conversion output must not overwrite the original");
    }
  }
  try {
    await runTranscode(inputPath, outputPath, options);
    if (options.signal?.aborted) throw abortError();
    const file = await stat(outputPath);
    if (!file.isFile() || file.size === 0) throw new Error("Video conversion produced an empty output");
    const metadata = await probeVideoMetadata(outputPath, options.signal);
    if (options.signal?.aborted) throw abortError();
    if (metadata.videoCodec !== "h264" || !metadata.duration || metadata.duration <= 0 ||
        !metadata.originalWidth || metadata.originalWidth <= 0 ||
        !metadata.originalHeight || metadata.originalHeight <= 0) {
      throw new Error("Video conversion output failed verification (expected H.264 with duration and dimensions)");
    }
    if (typeof options.latitude === "number" && typeof options.longitude === "number" &&
        Number.isFinite(options.latitude) && Number.isFinite(options.longitude) &&
        Math.abs(options.latitude) <= 90 && Math.abs(options.longitude) <= 180 &&
        (metadata.latitude === null || metadata.longitude === null ||
         Math.abs(metadata.latitude - options.latitude) > 0.00001 ||
         Math.abs(metadata.longitude - options.longitude) > 0.00001)) {
      throw new Error("Video conversion did not preserve GPS coordinates; original retained");
    }
  } catch (error) {
    await rm(outputPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
