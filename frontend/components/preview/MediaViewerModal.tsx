"use client";

import React, { useState, useEffect, useRef } from "react";
import { useDialog } from "@/hooks/useDialog";
import { X, Download, FileText, AlertTriangle, Loader2, ExternalLink } from "lucide-react";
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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/80 backdrop-blur-xl animate-in fade-in duration-200">
      <div 
        className="fixed inset-0"
        onClick={onClose}
      />

      <div ref={panel} role="dialog" aria-modal="true" aria-label={`Preview ${item.name}`} className={`media-panel ${isPdf ? "pdf-media-panel" : ""} relative w-full ${isAudio ? "max-w-lg max-h-[92dvh]" : "max-w-5xl h-[92dvh] max-h-[92dvh]"} flex flex-col rounded-2xl glass-panel shadow-2xl border border-white/10 overflow-hidden z-10 animate-in zoom-in-95 duration-200`}>
        {/* Header */}
        <div className="px-3.5 sm:px-5 py-2.5 sm:py-3 bg-neutral-900/85 border-b border-white/5 flex items-center justify-between shrink-0 gap-2">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0 pr-2">
            <FileIcon item={item} className="w-5 h-5 shrink-0" />
            <div className="flex flex-col min-w-0">
              <h3 className="text-xs sm:text-sm font-semibold text-neutral-100 truncate max-w-[150px] sm:max-w-md md:max-w-lg" title={item.name}>
                {item.name}
              </h3>
              <span className="text-[10px] sm:text-[11px] font-mono text-neutral-400">
                {formatBytes(item.size)}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {isPdf && (
              <a
                href={getPreviewUrl(item.id, item.revision)}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 sm:gap-1.5 px-2.5 py-1.5 text-xs rounded-xl bg-cyan-500/10 text-cyan-400 hover:bg-cyan-500/20 transition-colors border border-cyan-500/20 font-medium"
                title="Open in native browser tab"
                aria-label="Open PDF in new tab"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Open in New Tab</span>
              </a>
            )}

            <a
              href={getDownloadUrl(item.id, item.revision)}
              download
              className="flex items-center gap-1 sm:gap-1.5 px-2.5 py-1.5 text-xs rounded-xl bg-white/5 text-neutral-300 hover:text-white hover:bg-white/10 transition-colors border border-white/5 font-medium"
              title="Download file"
              aria-label="Download file"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Download</span>
            </a>

            <button
              onClick={onClose}
              className="p-1.5 rounded-xl text-neutral-400 hover:text-white hover:bg-white/10 transition-colors"
              title="Close viewer"
              aria-label="Close viewer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Content Viewer Body */}
        <div className={`flex-1 overflow-hidden ${isPdf ? "p-0 sm:p-3" : "p-2 sm:p-3"} flex flex-col bg-black/40 min-h-0`}>
          {previewError || limitError ? (
            <div className="flex-1 flex flex-col items-center justify-center p-12 text-center max-w-md mx-auto animate-in fade-in zoom-in-95 duration-200">
              <div className="w-14 h-14 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-4 shadow-[0_0_30px_rgba(245,158,11,0.2)]">
                <AlertTriangle className="w-7 h-7" />
              </div>
              <h4 className="text-sm font-semibold text-neutral-100 mb-1">Preview Unavailable</h4>
              <p className="text-xs text-neutral-400 mt-1 leading-relaxed">
                {previewError || limitError}
              </p>
              <div className="mt-6 flex items-center gap-3">
                <button
                  onClick={onClose}
                  className="px-4 py-2 rounded-xl text-xs font-medium text-neutral-300 hover:text-white bg-neutral-900 border border-white/10 hover:bg-neutral-800 transition-all"
                >
                  Dismiss
                </button>
                <a
                  href={getDownloadUrl(item.id, item.revision)}
                  download
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-medium text-black bg-cyan-400 hover:bg-cyan-300 transition-all shadow-md font-semibold"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download File</span>
                </a>
              </div>
            </div>
          ) : isVideo ? (
            <div className="flex-1 flex items-center justify-center p-4">
              <video
                key={item.id}
                controls
                autoPlay
                onError={() => setPreviewError("Playback failed: the file may have changed, the server may be unavailable, or the codec may be unsupported.")}
                className="max-w-full max-h-[75vh] rounded-xl shadow-2xl outline-none"
              >
                <source src={getStreamUrl(item.id, item.revision)} type={mime || "video/mp4"} />
                Your browser does not support HTML5 video streaming.
              </video>
            </div>
          ) : isAudio ? (
            <AudioViewer
              key={item.id}
              item={item}
              streamUrl={getStreamUrl(item.id, item.revision)}
              onError={(msg) => setPreviewError(msg)}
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
              downloadUrl={getDownloadUrl(item.id, item.revision)}
              filename={item.name}
            />
          ) : isText ? (
            loadingText ? (
              <div className="flex-1 flex flex-col items-center justify-center text-neutral-400 gap-3">
                <Loader2 className="w-6 h-6 animate-spin text-cyan-400" />
                <span className="text-xs font-mono">Decrypting file chunks...</span>
              </div>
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
            <div className="flex-1 flex flex-col items-center justify-center p-12 text-center max-w-md mx-auto">
              <FileText className="w-14 h-14 text-neutral-600 mb-4" />
              <h4 className="text-sm font-semibold text-neutral-200">Preview Not Available</h4>
              <p className="text-xs text-neutral-400 mt-1.5 leading-relaxed">
                This file format cannot be rendered directly in-browser. You can download the decrypted file directly.
              </p>
              <a
                href={getDownloadUrl(item.id, item.revision)}
                download
                className="mt-6 flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold text-black bg-gradient-to-r from-cyan-400 to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 shadow-lg transition-all"
              >
                <Download className="w-4 h-4" />
                <span>Download Decrypted File</span>
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
