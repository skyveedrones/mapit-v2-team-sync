import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Download, X, ZoomIn, ZoomOut } from "lucide-react";
import { toast } from "sonner";
import { getVideoPlaybackUrl, getVideoProcessingLabel } from "../shared/videoPlayback";

interface MediaViewerProps {
  isOpen: boolean;
  onClose: () => void;
  media: {
    id: number;
    filename: string;
    url: string;
    thumbnailUrl?: string;
    highResUrl?: string;
    highResFileSize?: number;
    originalWidth?: number;
    originalHeight?: number;
    mediaType: "photo" | "video";
    capturedAt?: Date;
    cameraMake?: string;
    cameraModel?: string;
    altitude?: number;
    latitude?: number;
    longitude?: number;
    transcodedUrl?: string | null;
    transcodeStatus?: "none" | "pending" | "processing" | "completed" | "failed" | null;
    processingStatus?: "pending" | "processing" | "completed" | "failed" | null;
    videoCodec?: string | null;
  };
}

export function MediaViewer({ isOpen, onClose, media }: MediaViewerProps) {
  const [zoom, setZoom] = useState(1);
  const [isDownloading, setIsDownloading] = useState(false);
  const playbackUrl = media.mediaType === "video"
    ? getVideoPlaybackUrl({ url: media.url, transcodedUrl: media.transcodedUrl, transcodeStatus: media.transcodeStatus })
    : media.url;
  const conversionLabel = media.mediaType === "video" ? getVideoProcessingLabel(media) : null;

  const handleDownloadHighRes = async () => {
    if (!media.highResUrl) {
      toast.error("High-resolution version not available");
      return;
    }
    try {
      setIsDownloading(true);
      const response = await fetch(media.highResUrl);
      if (!response.ok) throw new Error("Download failed");
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = media.filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);
      toast.success("Download started");
    } catch (error) {
      toast.error("Failed to download file");
      console.error(error);
    } finally {
      setIsDownloading(false);
    }
  };

  const formatFileSize = (bytes?: number) => {
    if (!bytes) return "Unknown";
    const mb = bytes / (1024 * 1024);
    return mb > 1 ? `${mb.toFixed(2)} MB` : `${(bytes / 1024).toFixed(2)} KB`;
  };

  const formatDate = (date?: Date) => {
    if (!date) return "Unknown";
    return new Date(date).toLocaleDateString("en-US", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate">{media.filename}</span>
              {conversionLabel && <span className="shrink-0 rounded bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">{conversionLabel}</span>}
            </span>
            <button onClick={onClose} className="p-1 hover:bg-muted rounded-md transition-colors">
              <X className="w-5 h-5" />
            </button>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          <div className="bg-muted rounded-lg overflow-hidden flex items-center justify-center min-h-[400px]">
            {media.mediaType === "photo" ? (
              <img src={media.url} alt={media.filename} className="max-w-full max-h-[500px] object-contain" style={{ transform: `scale(${zoom})` }} />
            ) : (
              <video key={playbackUrl} src={playbackUrl} controls playsInline className="max-w-full max-h-[500px] object-contain" />
            )}
          </div>

          {media.mediaType === "video" && (media.transcodeStatus === "pending" || media.transcodeStatus === "processing" || media.transcodeStatus === "failed") && (
            <p className={`text-xs ${media.transcodeStatus === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
              {media.transcodeStatus === "pending" && "Video checks are in progress; the original may still play."}
              {media.transcodeStatus === "processing" && `${conversionLabel}; the original may still play.`}
              {media.transcodeStatus === "failed" && "Video processing failed; use the gallery repair action to retry."}
            </p>
          )}

          {media.mediaType === "photo" && (
            <div className="flex gap-2 justify-center">
              <Button variant="outline" size="sm" onClick={() => setZoom(Math.max(0.5, zoom - 0.1))}><ZoomOut className="w-4 h-4" /></Button>
              <span className="px-4 py-2 text-sm text-muted-foreground">{Math.round(zoom * 100)}%</span>
              <Button variant="outline" size="sm" onClick={() => setZoom(Math.min(3, zoom + 0.1))}><ZoomIn className="w-4 h-4" /></Button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-4 text-sm">
            {media.originalWidth && media.originalHeight && <div><p className="text-muted-foreground">Resolution</p><p className="font-medium">{media.originalWidth} × {media.originalHeight}</p></div>}
            {media.capturedAt && <div><p className="text-muted-foreground">Captured</p><p className="font-medium">{formatDate(media.capturedAt)}</p></div>}
            {media.mediaType === "video" && media.videoCodec && <div><p className="text-muted-foreground">Codec</p><p className="font-medium">Original {media.videoCodec}{media.transcodeStatus === "completed" ? " · H.264 playback" : ""}</p></div>}
            {media.cameraMake && <div><p className="text-muted-foreground">Camera</p><p className="font-medium">{media.cameraMake}{media.cameraModel ? ` ${media.cameraModel}` : ""}</p></div>}
            {media.altitude && <div><p className="text-muted-foreground">Altitude</p><p className="font-medium">{parseFloat(media.altitude.toString()).toFixed(1)} m</p></div>}
            {media.latitude && media.longitude && <div className="col-span-2"><p className="text-muted-foreground">Location</p><p className="font-medium">{parseFloat(media.latitude.toString()).toFixed(6)}, {parseFloat(media.longitude.toString()).toFixed(6)}</p></div>}
          </div>

          {media.highResUrl && (
            <div className="bg-muted p-4 rounded-lg space-y-3">
              <div className="flex items-center justify-between"><div><p className="font-medium">High-Resolution Download</p><p className="text-sm text-muted-foreground">{formatFileSize(media.highResFileSize)}</p></div><Button onClick={handleDownloadHighRes} disabled={isDownloading} className="gap-2"><Download className="w-4 h-4" />{isDownloading ? "Downloading..." : "Download"}</Button></div>
              <p className="text-xs text-muted-foreground">Download the original high-resolution version of this image for professional use, printing, or archival.</p>
            </div>
          )}
          <Button onClick={onClose} variant="outline" className="w-full">Close</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
