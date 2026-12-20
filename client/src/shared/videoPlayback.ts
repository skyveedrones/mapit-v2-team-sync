export type VideoTranscodeStatus = "none" | "pending" | "processing" | "completed" | "failed";

export interface VideoPlaybackInput {
  url: string;
  transcodedUrl?: string | null;
  transcodeStatus?: VideoTranscodeStatus | null;
}

/** Use the H.264 asset only after the server marks transcoding complete. */
export function getVideoPlaybackUrl({ url, transcodedUrl, transcodeStatus }: VideoPlaybackInput): string {
  return transcodeStatus === "completed" && transcodedUrl ? transcodedUrl : url;
}

export function getVideoProcessingLabel(input: {
  transcodeStatus?: VideoTranscodeStatus | null;
  videoCodec?: string | null;
}): string | null {
  if (input.transcodeStatus === "pending") return "Checking video";
  if (input.transcodeStatus === "processing") return /^(hevc|h265|h\.265)$/i.test(input.videoCodec || "")
    ? "Converting to H.264" : "Checking video";
  if (input.transcodeStatus === "completed") return "H.264 ready";
  if (input.transcodeStatus === "failed") return "Video processing failed";
  return /^(h264|avc|avc1|h\.264)$/i.test(input.videoCodec || "") ? "H.264 ready" : null;
}
