"use client";

import React, { useState, useEffect } from "react";
import { X, Download, Copy, Check, Film, Music, FileText, AlertTriangle } from "lucide-react";
import { FileNode } from "@/lib/types";
import { getDownloadUrl, getStreamUrl } from "@/lib/api";
import { formatBytes } from "@/lib/utils";

interface MediaViewerModalProps {
  item: FileNode | null;
  onClose: () => void;
}

export default function MediaViewerModal({ item, onClose }: MediaViewerModalProps) {
  const [textContent, setTextContent] = useState<string | null>(null);
  const [loadingText, setLoadingText] = useState(false);
  const [copied, setCopied] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  useEffect(() => {
    setPreviewError(null);
    setTextContent(null);

    if (!item) {
      return;
    }

    const mime = item.mime_type?.toLowerCase() || "";
    const ext = item.name.split(".").pop()?.toLowerCase() || "";
    const isText =
      mime.startsWith("text/") ||
      ["txt", "md", "json", "py", "ts", "tsx", "js", "jsx", "html", "css", "yaml", "yml", "sh", "sql", "env", "toml"].includes(ext);

    if (isText) {
      setLoadingText(true);
      fetch(getDownloadUrl(item.id))
        .then(async (res) => {
          if (!res.ok) {
            let detail = "Failed to load preview";
            try {
              const errJson = await res.json();
              if (errJson.detail) detail = errJson.detail;
            } catch {
              detail = await res.text();
            }
            throw new Error(detail || `HTTP ${res.status}`);
          }
          return res.text();
        })
        .then((txt) => {
          setTextContent(txt);
          setLoadingText(false);
        })
        .catch((err) => {
          setPreviewError(err.message || "Failed to load text preview.");
          setLoadingText(false);
        });
    }
  }, [item]);

  if (!item) return null;

  const mime = item.mime_type?.toLowerCase() || "";
  const ext = item.name.split(".").pop()?.toLowerCase() || "";
  const isVideo = mime.startsWith("video/") || ["mp4", "mkv", "webm", "mov", "avi"].includes(ext);
  const isAudio = mime.startsWith("audio/") || ["mp3", "wav", "ogg", "flac", "m4a", "aac"].includes(ext);
  const isImage = mime.startsWith("image/") || ["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp"].includes(ext);

  const copyText = () => {
    if (textContent) {
      navigator.clipboard.writeText(textContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/80 backdrop-blur-xl animate-in fade-in duration-200">
      <div 
        className="fixed inset-0"
        onClick={onClose}
      />

      <div className="relative w-full max-w-4xl max-h-[92vh] flex flex-col rounded-2xl glass-panel shadow-2xl border border-white/10 overflow-hidden z-10 animate-in zoom-in-95 duration-200">
        {/* Header */}
        <div className="px-3.5 sm:px-5 py-2.5 sm:py-3.5 bg-neutral-900/80 border-b border-white/5 flex items-center justify-between shrink-0 gap-2">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0 pr-2">
            <h3 className="text-xs sm:text-sm font-semibold text-neutral-100 truncate max-w-[130px] sm:max-w-xs md:max-w-md" title={item.name}>
              {item.name}
            </h3>
            <span className="text-[10px] sm:text-[11px] font-mono text-neutral-400 shrink-0">
              {formatBytes(item.size)}
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {textContent && (
              <button
                onClick={copyText}
                className="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 text-xs rounded-lg bg-neutral-800 text-neutral-300 hover:text-white hover:bg-neutral-700 transition-colors"
                title="Copy contents"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span className="hidden sm:inline">{copied ? "Copied" : "Copy"}</span>
              </button>
            )}

            <a
              href={getDownloadUrl(item.id)}
              download
              className="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 text-xs rounded-lg bg-cyan-500/10 text-cyan-400 hover:bg-cyan-500/20 transition-colors border border-cyan-500/20"
              title="Download file"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Download</span>
            </a>

            <button
              onClick={onClose}
              className="p-1 sm:p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 transition-colors"
              title="Close modal"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Content Viewer Body */}
        <div className="flex-1 overflow-auto p-4 flex items-center justify-center bg-black/40 min-h-[300px]">
          {previewError ? (
            <div className="flex flex-col items-center justify-center p-12 text-center max-w-md animate-in fade-in zoom-in-95 duration-200">
              <div className="w-14 h-14 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-4 shadow-[0_0_30px_rgba(245,158,11,0.2)]">
                <AlertTriangle className="w-7 h-7" />
              </div>
              <h4 className="text-sm font-semibold text-neutral-100 mb-1">Unable to Decrypt / Preview File</h4>
              <p className="text-xs text-neutral-400 mt-1 leading-relaxed">
                {previewError}
              </p>
              <div className="mt-6 flex items-center gap-3">
                <button
                  onClick={onClose}
                  className="px-4 py-2 rounded-xl text-xs font-medium text-neutral-300 hover:text-white bg-neutral-900 border border-white/10 hover:bg-neutral-800 transition-all"
                >
                  Dismiss
                </button>
                <a
                  href={getDownloadUrl(item.id)}
                  download
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-medium text-black bg-cyan-400 hover:bg-cyan-300 transition-all shadow-md"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Try Download</span>
                </a>
              </div>
            </div>
          ) : isVideo ? (
            <video
              controls
              autoPlay
              onError={() => setPreviewError("Media streaming failed: Could not decrypt file chunks from Telegram.")}
              className="max-w-full max-h-[72vh] rounded-lg shadow-2xl outline-none"
            >
              <source src={getStreamUrl(item.id)} type={mime || "video/mp4"} />
              Your browser does not support HTML5 video streaming.
            </video>
          ) : isAudio ? (
            <div className="w-full max-w-lg p-8 rounded-2xl bg-neutral-900/60 border border-white/5 flex flex-col items-center text-center">
              <div className="w-16 h-16 rounded-2xl bg-fuchsia-500/10 border border-fuchsia-500/20 flex items-center justify-center text-fuchsia-400 mb-6 shadow-[0_0_30px_rgba(217,70,239,0.2)]">
                <Music className="w-8 h-8" />
              </div>
              <h4 className="text-sm font-semibold text-white mb-1 truncate max-w-xs">{item.name}</h4>
              <p className="text-xs text-neutral-400 mb-6 font-mono">{formatBytes(item.size)}</p>
              <audio
                controls
                autoPlay
                onError={() => setPreviewError("Audio playback failed: Could not decrypt audio stream.")}
                className="w-full"
              >
                <source src={getStreamUrl(item.id)} type={mime || "audio/mpeg"} />
                Your browser does not support audio playback.
              </audio>
            </div>
          ) : isImage ? (
            <div className="max-w-full max-h-[72vh] flex items-center justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={getDownloadUrl(item.id)}
                alt={item.name}
                onError={() => setPreviewError("Image failed to load: Authentication tag mismatch or corrupted file.")}
                className="max-w-full max-h-[72vh] object-contain rounded-lg shadow-2xl"
              />
            </div>
          ) : textContent !== null ? (
            <div className="w-full h-full max-h-[72vh] overflow-auto rounded-lg bg-neutral-950 p-4 border border-white/5">
              {loadingText ? (
                <div className="text-neutral-500 text-xs">Loading text preview...</div>
              ) : (
                <pre className="text-xs text-neutral-200 font-mono whitespace-pre-wrap break-all leading-relaxed">
                  {textContent}
                </pre>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center p-12 text-center">
              <FileText className="w-12 h-12 text-neutral-600 mb-4" />
              <h4 className="text-sm font-semibold text-neutral-200">Preview Not Available</h4>
              <p className="text-xs text-neutral-400 mt-1 max-w-xs">
                This file format cannot be rendered in-browser. You can download the decrypted file directly.
              </p>
              <a
                href={getDownloadUrl(item.id)}
                download
                className="mt-5 flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-medium text-black bg-gradient-to-r from-cyan-400 to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 shadow-lg transition-all"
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
