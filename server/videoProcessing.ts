import { nanoid } from "nanoid";
import { storageGetReadUrl, storagePut } from "./storage";
import { extractVideoThumbnailFromUrl } from "./videoThumbnail";
import { extractVideoMetadata, videoMetadataFields } from "./videoMetadata";

/** Resolve private R2 reads without saving temporary signed URLs in the DB. */
export async function videoReadSource(url: string, fileKey: string, projectId: number): Promise<string> {
  const parsed = new URL(url);
  const r2Base = process.env.R2_PUBLIC_URL;
  const isR2 = r2Base && parsed.origin === new URL(r2Base).origin;
  if (isR2) {
    if (!fileKey.startsWith(`projects/${projectId}/`)) throw new Error("Video key does not belong to this project");
    return storageGetReadUrl(fileKey);
  }
  // Legacy project media lives on these providers. Do not pass arbitrary hosts
  // from a client URL to FFmpeg, ffprobe, or the telemetry downloader.
  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || parsed.username || parsed.password ||
      !(hostname.endsWith(".cloudfront.net") || hostname === "res.cloudinary.com" || hostname === "files.manuscdn.com")) {
    throw new Error("Unsupported video storage URL");
  }
  return url;
}

export async function prepareVideoMedia(options: {
  url: string;
  fileKey: string;
  projectId: number;
  thumbnailUrl?: string | null;
}) {
  const source = await videoReadSource(options.url, options.fileKey, options.projectId);
  const [metadata, frame] = await Promise.all([
    extractVideoMetadata(source),
    options.thumbnailUrl ? Promise.resolve(null) : extractVideoThumbnailFromUrl(source, 1),
  ]);
  let thumbnailUrl = options.thumbnailUrl || null;
  if (frame) {
    try {
      const key = `projects/${options.projectId}/thumbnails/${nanoid(12)}-thumb.jpg`;
      thumbnailUrl = (await storagePut(key, frame, "image/jpeg")).url;
    } catch (error) {
      console.error("[VideoProcessing] Could not store thumbnail:", error);
    }
  }
  const fields = videoMetadataFields(metadata);
  return {
    ...fields,
    thumbnailUrl,
    processingStatus: fields.duration !== null || thumbnailUrl ? "completed" as const : "failed" as const,
    processingError: fields.duration !== null || thumbnailUrl ? null : "Video metadata/thumbnail extraction failed. Use Repair video metadata & thumbnails to retry.",
  };
}
