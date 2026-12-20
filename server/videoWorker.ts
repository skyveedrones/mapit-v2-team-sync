/** Application-owned post-upload processing; no external scheduler or paid API. */
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { eq, sql } from "drizzle-orm";
import { media } from "../drizzle/schema";
import { getDb } from "./db";
import { videoReadSource } from "./videoProcessing";
import { extractVideoMetadata, videoMetadataFields } from "./videoMetadata";
import { extractVideoThumbnailFromUrl } from "./videoThumbnail";
import { transcodeVideoToH264 } from "./videoTranscoder";
import { storageDelete, storagePut, storagePutFile } from "./storage";

type Media = typeof media.$inferSelect;
const POLL_MS = 15_000;
const LEASE_MS = 180_000;
const JOB_TIMEOUT_MS = 40 * 60_000;
const MAX_SOURCE_BYTES = 4 * 1024 ** 3;
const now = () => new Date().toISOString();
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const mergedMetadata = (patch: Record<string, unknown>) =>
  sql`JSON_MERGE_PATCH(COALESCE(${media.metadata}, JSON_OBJECT()), ${JSON.stringify(patch)})`;
const owned = (id: number, token: string) => sql`${media.id} = ${id}
  AND ${media.deletedAt} IS NULL AND ${media.transcodeStatus} = 'processing'
  AND JSON_UNQUOTE(JSON_EXTRACT(${media.metadata}, '$.videoJobToken')) = ${token}`;

async function downloadOriginal(source: string, path: string, expectedBytes: number, signal: AbortSignal) {
  const space = await statfs(tmpdir());
  if (expectedBytes > MAX_SOURCE_BYTES) throw new Error("Video exceeds the 4 GiB processing limit; original retained");
  if (space.bavail * space.bsize < Math.max(expectedBytes * 3, 512 * 1024 ** 2)) {
    throw new Error("Not enough temporary disk for video processing; original retained");
  }
  const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
  const response = await fetch(source, { signal: timeoutSignal });
  if (!response.ok || !response.body) throw new Error(`Original video read failed (HTTP ${response.status})`);
  if (Number(response.headers.get("content-length")) > MAX_SOURCE_BYTES) {
    await response.body.cancel();
    throw new Error("Video exceeds the 4 GiB processing limit; original retained");
  }
  let bytes = 0;
  const guard = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes > MAX_SOURCE_BYTES ? new Error("Video exceeded processing byte limit") : null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body as any), guard, createWriteStream(path), { signal: timeoutSignal });
  if (!bytes || (expectedBytes > 0 && bytes !== expectedBytes)) throw new Error("Incomplete original video download");
}

async function processVideo(item: Media, token: string, controller: AbortController) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const dir = await mkdtemp(join(tmpdir(), "mapit-video-job-"));
  const signal = controller.signal;
  const heartbeat = setInterval(() => {
    db.update(media).set({ updatedAt: now() }).where(owned(item.id, token))
      .then(result => { if (!result[0].affectedRows) controller.abort(new Error("Video claim lost or media deleted")); })
      .catch(() => controller.abort(new Error("Video claim heartbeat failed")));
  }, 30_000);
  const timer = setTimeout(() => controller.abort(new Error("Video processing timed out; original retained")), JOB_TIMEOUT_MS);
  const createdKeys: string[] = [];
  try {
    const source = await videoReadSource(item.url, item.fileKey, item.projectId);
    const originalPath = join(dir, "original.mp4");
    await downloadOriginal(source, originalPath, item.fileSize, signal);
    const metadata = await extractVideoMetadata(originalPath, signal);
    signal.throwIfAborted();
    if (!metadata.videoCodec) throw new Error("Could not detect the primary video codec; check FFPROBE_PATH");
    const codec = metadata.videoCodec.toLowerCase();
    const needsConversion = ["hevc", "h265", "h.265"].includes(codec);
    const isH264 = ["h264", "avc", "avc1", "h.264"].includes(codec);
    if (!needsConversion && !isH264) throw new Error(`Unsupported video codec ${codec}; original retained`);
    const fields = videoMetadataFields(metadata);
    const gps = {
      latitude: item.latitude !== null && item.longitude !== null ? Number(item.latitude) : metadata.latitude,
      longitude: item.latitude !== null && item.longitude !== null ? Number(item.longitude) : metadata.longitude,
      altitude: item.altitude !== null ? Number(item.altitude) : metadata.altitude,
      capturedAt: item.capturedAt ?? metadata.capturedAt,
    };
    // Publish original-source metadata before encoding so GPS passes to the UI
    // even when encoding fails. COALESCE preserves saved/manual fields live.
    const saved = await db.transaction(async tx => {
      const [current] = await tx.select().from(media).where(owned(item.id, token)).for("update");
      if (!current) throw new Error("Video claim lost or media deleted");
      const keepPair = current.latitude !== null && current.longitude !== null;
      gps.latitude = keepPair ? Number(current.latitude) : metadata.latitude;
      gps.longitude = keepPair ? Number(current.longitude) : metadata.longitude;
      gps.altitude = current.altitude !== null ? Number(current.altitude) : metadata.altitude;
      gps.capturedAt = current.capturedAt ?? metadata.capturedAt;
      return tx.update(media).set({
      videoCodec: fields.videoCodec,
      duration: fields.duration,
      resolution: fields.resolution,
      frameRate: fields.frameRate,
      originalWidth: fields.originalWidth,
      originalHeight: fields.originalHeight,
      latitude: keepPair ? current.latitude : fields.latitude ?? current.latitude,
      longitude: keepPair ? current.longitude : fields.longitude ?? current.longitude,
      altitude: sql`COALESCE(${media.altitude}, ${fields.altitude})`,
      capturedAt: sql`COALESCE(${media.capturedAt}, ${fields.capturedAt?.replace("T", " ").replace(/\.\d+Z$/, "") ?? null})`,
      cameraMake: sql`COALESCE(${media.cameraMake}, ${fields.cameraMake})`,
      cameraModel: sql`COALESCE(${media.cameraModel}, ${fields.cameraModel})`,
      metadata: mergedMetadata({ ...fields.metadata, originalVideoCodec: codec }),
      updatedAt: now(),
      }).where(owned(item.id, token));
    });
    if (!saved[0].affectedRows) throw new Error("Video claim lost or media deleted");

    let playbackSource = originalPath;
    let transcodedUrl = item.transcodedUrl;
    let transcodedKey = item.transcodedKey;
    // A retry for a missing thumbnail can reuse a previously completed copy.
    if (needsConversion && transcodedUrl && transcodedKey) {
      playbackSource = await videoReadSource(transcodedUrl, transcodedKey, item.projectId);
    } else if (needsConversion) {
      const outputPath = join(dir, "playback-h264.mp4");
      await transcodeVideoToH264(originalPath, outputPath, signal, gps);
      signal.throwIfAborted();
      const key = `projects/${item.projectId}/playback/${item.id}-${token}-h264.mp4`;
      const uploaded = await storagePutFile(key, outputPath, "video/mp4", signal);
      createdKeys.push(uploaded.key);
      transcodedUrl = uploaded.url;
      transcodedKey = uploaded.key;
      playbackSource = outputPath;
    }
    signal.throwIfAborted();
    let thumbnailUrl = item.thumbnailUrl && item.thumbnailUrl !== item.url && !item.thumbnailUrl.includes("cloudinary")
      ? item.thumbnailUrl : null;
    let thumbnailKey = item.thumbnailKey;
    // HEVC thumbnails come from the browser-compatible playback copy.
    if (!thumbnailUrl || needsConversion) {
      const frame = await extractVideoThumbnailFromUrl(playbackSource, 1);
      signal.throwIfAborted();
      if (frame) {
        const key = `projects/${item.projectId}/thumbnails/${item.id}-${token}.jpg`;
        const thumbnail = await storagePut(key, frame, "image/jpeg");
        createdKeys.push(thumbnail.key);
        thumbnailUrl = thumbnail.url;
        thumbnailKey = thumbnail.key;
      }
    }
    // A portable summary passes GPS through with the playback copy, while the
    // untouched source retains ALL proprietary/timed DJI telemetry tracks.
    const sidecar = {
      version: 1, sourceFileKey: item.fileKey, originalCodec: codec, playbackCodec: "h264",
      gps, cameraMake: item.cameraMake ?? metadata.cameraMake,
      cameraModel: item.cameraModel ?? metadata.cameraModel,
      duration: metadata.duration, resolution: metadata.resolution, frameRate: metadata.frameRate,
      originalTelemetryPreserved: true,
      timedTelemetrySource: item.fileKey,
      gpsEmbedding: needsConversion && gps.latitude !== null && gps.longitude !== null ? "QuickTime location" : "original source",
      warnings: metadata.warnings,
    };
    const sidecarKey = `projects/${item.projectId}/playback/${item.id}-${token}-metadata.json`;
    const sidecarFile = await storagePut(sidecarKey, JSON.stringify(sidecar), "application/json");
    createdKeys.push(sidecarFile.key);
    signal.throwIfAborted();
    const result = await db.update(media).set({
      transcodedUrl: needsConversion ? transcodedUrl : item.transcodedUrl,
      transcodedKey: needsConversion ? transcodedKey : item.transcodedKey,
      transcodeStatus: needsConversion ? "completed" : "none",
      transcodeError: null,
      thumbnailUrl, thumbnailKey,
      processingStatus: thumbnailUrl ? "completed" : "failed",
      processingError: thumbnailUrl ? null : "Video is ready, but the thumbnail could not be generated. Use Process video & repair thumbnails to retry.",
      metadata: mergedMetadata({
        videoJobToken: null,
        videoPlayback: { codec: "h264", converted: needsConversion, gps, metadataUrl: sidecarFile.url,
          originalTelemetryKey: item.fileKey, dimensionsAndFrameRatePreserved: true },
      }),
      updatedAt: now(),
    }).where(owned(item.id, token));
    if (!result[0].affectedRows) throw new Error("Video claim lost or media deleted");
    createdKeys.length = 0; // Published objects now belong to the media record.
    console.log(`[VideoWorker] Media ${item.id}: ${codec}${needsConversion ? " -> h264" : " (no conversion)"}`);
  } catch (error) {
    // Never log a signed source URL or FFmpeg command containing one.
    const message = (error instanceof Error ? error.message : String(error))
      .replace(/https?:\/\/\S+/g, "[storage URL]").slice(0, 1500);
    const interrupted = signal.aborted && String(signal.reason?.message || signal.reason).includes("Railway shutting down");
    await db.update(media).set({
      transcodeStatus: interrupted ? "pending" : "failed", transcodeError: interrupted ? null : message,
      processingStatus: interrupted ? "pending" : "failed", processingError: interrupted ? null : message,
      metadata: mergedMetadata({ videoJobToken: null }), updatedAt: now(),
    }).where(owned(item.id, token)).catch(() => {});
    console.error(`[VideoWorker] Media ${item.id}: ${message}`);
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timer);
    await Promise.all(createdKeys.map(key => storageDelete(key).catch(() => {})));
    await rm(dir, { recursive: true, force: true });
  }
}

/** Pending rows survive redeploys. Claims are atomic across Railway replicas. */
export function startVideoWorker(): () => Promise<void> {
  const explicitlyEnabled = process.env.MAPIT_VIDEO_WORKER_ENABLED === "true";
  const railway = Boolean(process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_PROJECT_ID);
  if (process.env.MAPIT_VIDEO_WORKER_ENABLED === "false" ||
      (!explicitlyEnabled && !(process.env.NODE_ENV === "production" && railway))) {
    return async () => {};
  }
  let stopped = false;
  let active: Promise<void> | null = null;
  let controller: AbortController | null = null;
  let current: { id: number; token: string } | null = null;
  async function tick() {
    if (stopped || active) return;
    const db = await getDb();
    if (!db) return;
    const stale = new Date(Date.now() - LEASE_MS).toISOString();
    await db.update(media).set({
      transcodeStatus: "pending", processingStatus: "pending",
      metadata: mergedMetadata({ videoJobToken: null }), updatedAt: now(),
    }).where(sql`${media.mediaType} = 'video' AND ${media.deletedAt} IS NULL
      AND ${media.transcodeStatus} = 'processing' AND ${media.updatedAt} < ${stale}`);
    const [item] = await db.select().from(media).where(sql`${media.mediaType} = 'video'
      AND ${media.deletedAt} IS NULL AND ${media.transcodeStatus} = 'pending'`)
      .orderBy(media.createdAt).limit(1);
    if (!item || stopped) return;
    const token = randomUUID();
    const claim = await db.update(media).set({
      transcodeStatus: "processing", processingStatus: "processing",
      transcodeError: null, processingError: null,
      metadata: mergedMetadata({ videoJobToken: token }), updatedAt: now(),
    }).where(sql`${media.id} = ${item.id} AND ${media.transcodeStatus} = 'pending' AND ${media.deletedAt} IS NULL`);
    if (!claim[0].affectedRows) return;
    controller = new AbortController();
    current = { id: item.id, token };
    await processVideo(item, token, controller);
    controller = null;
    current = null;
  }
  function run() {
    if (stopped || active) return;
    active = tick().catch(error => console.error("[VideoWorker] Queue unavailable:", error instanceof Error ? error.message : "unknown"))
      .finally(() => { active = null; });
  }
  const interval = setInterval(run, POLL_MS);
  interval.unref();
  run();
  console.log("[VideoWorker] Post-upload codec/GPS processing enabled (one job per process)");
  return async () => {
    stopped = true;
    clearInterval(interval);
    controller?.abort(new Error("Railway shutting down; job will resume"));
    if (active) await Promise.race([active, new Promise(resolve => setTimeout(resolve, 8_000))]);
    // Processing may have recorded an abort as failed; release only our claim.
    if (current) {
      const db = await getDb();
      await db?.update(media).set({
        transcodeStatus: "pending", processingStatus: "pending",
        metadata: mergedMetadata({ videoJobToken: null }), updatedAt: now(),
      }).where(owned(current.id, current.token));
    }
  };
}
