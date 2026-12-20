/** Repair missing thumbnails and video metadata; preserve existing GPS edits. */
import { getDb } from "./db";
import { media } from "../drizzle/schema";
import { eq, sql } from "drizzle-orm";
import { storagePut } from "./storage";
import { generateThumbnail } from "./watermark";
import { prepareVideoMedia } from "./videoProcessing";
import { nanoid } from "nanoid";

const MAX_IMAGE_BYTES = 50 * 1024 * 1024;

async function fetchBufferWithSizeGuard(url: string): Promise<Buffer | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`Image read HTTP ${response.status}`);
    if (Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
      await response.body.cancel();
      return null;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_IMAGE_BYTES) { await reader.cancel(); return null; }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function regenerateMissingThumbnails(projectId?: number) {
  const db = await getDb();
  if (!db) throw new Error("Failed to connect to database");
  const candidates = sql`${media.deletedAt} IS NULL AND (
    ${media.thumbnailUrl} IS NULL OR ${media.thumbnailUrl} = ${media.url}
    OR ${media.thumbnailUrl} LIKE '%cloudinary%'
    OR (${media.mediaType} = 'video' AND (${media.metadata} IS NULL
      OR ${media.duration} IS NULL OR ${media.videoCodec} IS NULL)))`;
  const items = await db.select().from(media).where(projectId === undefined
    ? candidates : sql`${candidates} AND ${media.projectId} = ${projectId}`);
  const results = { success: [] as number[], failed: [] as { id: number; error: string }[] };
  for (const item of items) {
    try {
      if (item.mediaType === "video") {
        const existingThumbnail = item.thumbnailUrl && item.thumbnailUrl !== item.url && !item.thumbnailUrl.includes("cloudinary")
          ? item.thumbnailUrl : null;
        const prepared = await prepareVideoMedia({
          url: item.url, fileKey: item.fileKey, projectId: item.projectId, thumbnailUrl: existingThumbnail,
        });
        const keepGps = item.latitude !== null && item.longitude !== null;
        await db.update(media).set({
          ...prepared,
          latitude: keepGps ? item.latitude : prepared.latitude,
          longitude: keepGps ? item.longitude : prepared.longitude,
          altitude: item.altitude ?? prepared.altitude,
          capturedAt: item.capturedAt ?? prepared.capturedAt,
          cameraMake: item.cameraMake ?? prepared.cameraMake,
          cameraModel: item.cameraModel ?? prepared.cameraModel,
          duration: item.duration ?? prepared.duration,
          resolution: item.resolution ?? prepared.resolution,
          frameRate: item.frameRate ?? prepared.frameRate,
          videoCodec: item.videoCodec ?? prepared.videoCodec,
          metadata: { ...(typeof item.metadata === "object" && item.metadata !== null ? item.metadata : {}), ...prepared.metadata },
          updatedAt: new Date().toISOString(),
        }).where(eq(media.id, item.id));
        if (!prepared.thumbnailUrl || prepared.processingStatus === "failed") {
          results.failed.push({ id: item.id, error: prepared.processingError || "Metadata updated, but video preview could not be generated" });
        } else {
          results.success.push(item.id);
        }
      } else if (item.mimeType.startsWith("image/")) {
        const buffer = await fetchBufferWithSizeGuard(item.url);
        if (!buffer) throw new Error("Image exceeds 50 MB thumbnail limit");
        const frame = await generateThumbnail(buffer, 300);
        const key = `projects/${item.projectId}/thumbnails/${nanoid(12)}-thumb.jpg`;
        const { url } = await storagePut(key, frame, "image/jpeg");
        await db.update(media).set({ thumbnailUrl: url, updatedAt: new Date().toISOString() }).where(eq(media.id, item.id));
        results.success.push(item.id);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[MediaRepair] id=${item.id}:`, message);
      results.failed.push({ id: item.id, error: message });
    }
  }
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const projectId = process.argv[2] ? parseInt(process.argv[2]) : undefined;
  regenerateMissingThumbnails(projectId)
    .then(result => process.exit(result.failed.length > 0 ? 1 : 0))
    .catch(() => process.exit(1));
}
