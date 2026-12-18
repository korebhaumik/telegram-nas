"use client";

import React, { useState, useEffect, useRef } from "react";
import { useDialog } from "@/hooks/useDialog";
import { X, Download, FileText, AlertTriangle, ExternalLink } from "lucide-react";
import { FileNode } from "@/lib/types";
import { getDownloadUrl, getStreamUrl, getPreviewUrl, apiFetch } from "@/lib/api";
import { formatBytes } from "@/lib/utils";
import FileIcon from "@/components/files/FileIcon";
import TextViewer from "./TextViewer";
import JsonViewer from "./JsonViewer";
import MarkdownViewer from "./MarkdownViewer";
import ImageViewer from "./ImageViewer";
import PdfViewer from "./PdfViewer";
import AudioViewer from "./AudioViewer";
import VideoViewer from "./VideoViewer";
import { ToolButton, ToolDivider } from "./ViewerToolbar";

interface MediaViewerModalProps {
  item: FileNode | null;
  onClose: () => void;
}

export default function MediaViewerModal({ item, onClose }: MediaViewerModalProps) {
  return item ? <FilePreview key={item.id} item={item} onClose={onClose} /> : null;
}

function FilePreview({ item, onClose }: MediaViewerModalProps) {
  const panel = useRef<HTMLDivElement>(null);
  useDialog(panel, onClose);
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, []);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [loadingText, setLoadingText] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const mime = item?.mime_type?.toLowerCase() || "";
  const ext = item?.name.split(".").pop()?.toLowerCase() || "";

  const isVideo = mime.startsWith("video/") || ["mp4", "mkv", "webm", "mov", "avi"].includes(ext);
  const isAudio = mime.startsWith("audio/") || ["mp3", "wav", "ogg", "flac", "m4a", "aac"].includes(ext);
  const isImage = mime.startsWith("image/") || ["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "ico"].includes(ext);
  const isPdf = mime === "application/pdf" || ext === "pdf";
  const isMarkdown = ext === "md" || ext === "markdown";
  const isJson = ext === "json" || mime === "application/json";
  const isText =
    isMarkdown ||
    isJson ||
    mime.startsWith("text/") ||
    [
      "txt", "py", "ts", "tsx", "js", "jsx", "html", "css", "yaml", "yml",
      "sh", "sql", "env", "toml", "xml", "csv", "log", "ini", "conf", "go",
      "rs", "c", "cpp", "h", "java", "kt", "rb", "php"
    ].includes(ext);

  const limitError = item && ((isText && item.size > 10 * 1024 * 1024) || (isPdf && item.size > 50 * 1024 * 1024))
    ? "This file exceeds the preview size limit. Download it instead." : null;
  useEffect(() => {
    const controller = new AbortController();
    if (!item || limitError) return;
    if (isText) {
      apiFetch(getDownloadUrl(item.id, item.revision), { signal: controller.signal })
        .then(async (res) => {
          if (!res.ok) {
            let detail = `Failed to load preview (HTTP ${res.status})`;
            const body = await res.text();
            try { detail = JSON.parse(body).detail || detail; } catch { /* use status */ }
            throw new Error(detail || `HTTP ${res.status}`);
          }
          return res.text();
        })
        .then((txt) => {
          if (controller.signal.aborted) return;
          setTextContent(txt);
          setLoadingText(false);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setPreviewError(err.message || "Failed to load file contents.");
          setLoadingText(false);
        });
    }
    return () => controller.abort();
  }, [item, isText, limitError]);

  if (!item) return null;
  const typeLabel = (ext || mime.split("/").pop() || "file").toUpperCase();
  const downloadUrl = getDownloadUrl(item.id, item.revision);

  return (
    <div className="viewer-overlay">
      <div ref={panel} role="dialog" aria-modal="true" aria-label={`Preview ${item.name}`} className="media-panel viewer-shell">
        <header className="viewer-header">
          <div className="viewer-title">
            <span className="viewer-file-icon"><FileIcon item={item} className="w-[18px] h-[18px]" /></span>
            <div className="min-w-0">
              <h2 title={item.name}>{item.name}</h2>
              <p>{formatBytes(item.size)}<span aria-hidden> · </span>{typeLabel}</p>
            </div>
          </div>

          <div className="viewer-actions">
            {isPdf && (
              <a href={getPreviewUrl(item.id, item.revision)} target="_blank" rel="noopener noreferrer" className="viewer-tool viewer-tool-outline" title="Open in new tab" aria-label="Open PDF in new tab">
                <ExternalLink aria-hidden />
                <span className="viewer-tool-text">Open</span>
              </a>
            )}
            <a href={downloadUrl} download className="viewer-tool viewer-tool-outline" title="Download file" aria-label="Download file">
              <Download aria-hidden />
              <span className="viewer-tool-text">Download</span>
            </a>
            <ToolDivider />
            <ToolButton icon={X} label="Close viewer" title="Close (Esc)" onClick={onClose} />
          </div>
        </header>

        <div className="viewer-body">
          {previewError || limitError ? (
            <div className="viewer-message" role="alert">
              <div className="viewer-message-icon"><AlertTriangle aria-hidden /></div>
              <h3>Preview unavailable</h3>
              <p>{previewError || limitError}</p>
              <div className="viewer-message-actions">
                <button type="button" className="viewer-tool viewer-tool-outline" onClick={onClose}>Dismiss</button>
                <a href={downloadUrl} download className="viewer-tool viewer-tool-primary"><Download aria-hidden /><span>Download file</span></a>
              </div>
            </div>
          ) : isVideo ? (
            <VideoViewer
              key={item.id}
              src={getStreamUrl(item.id, item.revision)}
              mime={mime || "video/mp4"}
              title={item.name}
              onError={setPreviewError}
            />
          ) : isAudio ? (
            <AudioViewer
              key={item.id}
              item={item}
              streamUrl={getStreamUrl(item.id, item.revision)}
              onError={setPreviewError}
            />
          ) : isImage ? (
            <ImageViewer
              key={item.id}
              src={getPreviewUrl(item.id, item.revision)}
              alt={item.name}
              onError={() => setPreviewError("Image unavailable: the file may have changed, the server may be unavailable, or the image format may be unsupported.")}
            />
          ) : isPdf ? (
            <PdfViewer
              key={item.id}
              src={getPreviewUrl(item.id, item.revision)}
              downloadUrl={downloadUrl}
              filename={item.name}
            />
          ) : isText ? (
            loadingText ? (
              <TextSkeleton />
            ) : textContent !== null ? (
              isMarkdown ? (
                <MarkdownViewer content={textContent} />
              ) : isJson ? (
                <JsonViewer content={textContent} />
              ) : (
                <TextViewer content={textContent} filename={item.name} />
              )
            ) : null
          ) : (
            <div className="viewer-message">
              <div className="viewer-message-icon" data-tone="muted"><FileText aria-hidden /></div>
              <h3>No preview for this format</h3>
              <p>This file can&apos;t be shown in the browser. Download it to open it locally.</p>
              <div className="viewer-message-actions">
                <a href={downloadUrl} download className="viewer-tool viewer-tool-primary"><Download aria-hidden /><span>Download file</span></a>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Placeholder lines shown while a text file is fetched and decrypted. */
function TextSkeleton() {
  const widths = [62, 84, 45, 91, 70, 38, 77, 55, 88, 66, 49, 80];
  return (
    <div className="viewer-frame" role="status" aria-label="Loading file contents">
      <div className="viewer-toolbar" aria-hidden>
        <div className="viewer-toolbar-section"><span className="skeleton h-6 w-24 rounded-full" /><span className="skeleton h-3 w-20 rounded" /></div>
        <div className="viewer-toolbar-section"><span className="skeleton h-9 w-40 rounded-xl" /></div>
      </div>
      <div className="flex-1 p-5 space-y-3 overflow-hidden" aria-hidden>
        {widths.map((width, index) => <span key={index} className="skeleton block h-3 rounded" style={{ width: `${width}%`, maxWidth: 760 }} />)}
      </div>
      <span className="sr-only">Decrypting file chunks…</span>
    </div>
  );
}
