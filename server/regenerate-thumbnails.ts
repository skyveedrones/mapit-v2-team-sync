/** Queue missing video metadata/playback and repair photo thumbnails. */
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { getDb } from "./db";
import { media } from "../drizzle/schema";
import { eq, sql } from "drizzle-orm";
import { storagePut } from "./storage";
import { generateThumbnail } from "./watermark";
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
      OR ${media.duration} IS NULL OR ${media.videoCodec} IS NULL
      OR ${media.processingStatus} = 'failed' OR ${media.transcodeStatus} = 'failed'
      OR (LOWER(${media.videoCodec}) IN ('hevc', 'h265', 'h.265') AND ${media.transcodedUrl} IS NULL))))`;
  const items = await db.select().from(media).where(projectId === undefined
    ? candidates : sql`${candidates} AND ${media.projectId} = ${projectId}`);
  const results = { success: [] as number[], queued: [] as number[], failed: [] as { id: number; error: string }[] };
  for (const item of items) {
    try {
      if (item.mediaType === "video") {
        // Do not reset a live claim or erase its original GPS, metadata or URLs.
        if (item.transcodeStatus === "pending" || item.transcodeStatus === "processing") continue;
        const result = await db.update(media).set({
          transcodeStatus: "pending", transcodeError: null,
          processingStatus: "pending", processingError: null,
          updatedAt: new Date().toISOString(),
        }).where(sql`${media.id} = ${item.id} AND ${media.deletedAt} IS NULL
          AND (${media.transcodeStatus} IS NULL OR ${media.transcodeStatus} NOT IN ('pending', 'processing'))`);
        if (result[0].affectedRows) results.queued.push(item.id);
      } else if (item.mimeType.startsWith("image/")) {
        const buffer = await fetchBufferWithSizeGuard(item.url);
        if (!buffer) throw new Error("Image exceeds 50 MB thumbnail limit");
        const frame = await generateThumbnail(buffer, 300);
        const key = `projects/${item.projectId}/thumbnails/${nanoid(12)}-thumb.jpg`;
        const { url } = await storagePut(key, frame, "image/jpeg");
        await db.update(media).set({ thumbnailUrl: url, thumbnailKey: key, updatedAt: new Date().toISOString() }).where(eq(media.id, item.id));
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

// esbuild puts this module in dist/index.js, so URL equality alone also matches
// the API entrypoint. Only the explicitly invoked thumbnail CLI may run or exit.
const entrypoint = process.argv[1];
if (entrypoint && /^regenerate-thumbnails\.(?:ts|js|mjs|cjs)$/.test(basename(entrypoint))
  && import.meta.url === pathToFileURL(entrypoint).href) {
  const projectId = process.argv[2] ? parseInt(process.argv[2]) : undefined;
  regenerateMissingThumbnails(projectId)
    .then(result => process.exit(result.failed.length > 0 ? 1 : 0))
    .catch(() => process.exit(1));
}
