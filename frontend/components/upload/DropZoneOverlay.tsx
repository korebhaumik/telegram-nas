"use client";

import React, { useEffect, useState } from "react";
import { Lock, ShieldCheck } from "lucide-react";

interface DropZoneOverlayProps {
  onFilesDropped: (files: File[]) => void;
}

export default function DropZoneOverlay({ onFilesDropped }: DropZoneOverlayProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [, setDragCounter] = useState(0);

  useEffect(() => {
    const handleDragEnter = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      setDragCounter((prev) => prev + 1);
      setIsDragging(true);
    };

    const handleDragLeave = (e: DragEvent) => {
      e.preventDefault();
      setDragCounter((prev) => {
        const next = prev - 1;
        if (next <= 0) {
          setIsDragging(false);
          return 0;
        }
        return next;
      });
    };

    const handleDragOver = (e: DragEvent) => {
      e.preventDefault();
    };

    const handleDrop = (e: DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      setDragCounter(0);

      if (e.dataTransfer && e.dataTransfer.files.length > 0) {
        onFilesDropped(Array.from(e.dataTransfer.files));
      }
    };

    window.addEventListener("dragenter", handleDragEnter);
    window.addEventListener("dragleave", handleDragLeave);
    window.addEventListener("dragover", handleDragOver);
    window.addEventListener("drop", handleDrop);

    return () => {
      window.removeEventListener("dragenter", handleDragEnter);
      window.removeEventListener("dragleave", handleDragLeave);
      window.removeEventListener("dragover", handleDragOver);
      window.removeEventListener("drop", handleDrop);
    };
  }, [onFilesDropped]);

  if (!isDragging) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xl transition-all duration-300 pointer-events-none select-none">
      <div className="p-10 rounded-3xl bg-neutral-900/90 border-2 border-dashed border-cyan-500/50 shadow-[0_0_80px_rgba(6,182,212,0.25)] flex flex-col items-center text-center max-w-md mx-4 animate-in fade-in zoom-in-95 duration-200">
        <div className="w-20 h-20 rounded-2xl bg-cyan-500/10 border border-cyan-500/30 flex items-center justify-center text-cyan-400 mb-6 shadow-[0_0_30px_rgba(6,182,212,0.3)] animate-pulse-glow">
          <Lock className="w-9 h-9" />
        </div>

        <h2 className="text-xl font-bold tracking-tight text-white mb-2 flex items-center gap-2">
          Drop to Encrypt & Store
        </h2>
        <p className="text-xs text-neutral-400 leading-relaxed max-w-xs">
          Files are sent to your NAS backend, which applies the configured storage encryption before uploading to Telegram. Use HTTPS for remote connections.
        </p>

        <div className="mt-6 flex items-center gap-2 px-3 py-1.5 rounded-full bg-cyan-500/10 border border-cyan-500/20 text-[11px] text-cyan-300">
          <ShieldCheck className="w-3.5 h-3.5" />
          <span>Backend-managed encrypted storage</span>
        </div>
      </div>
    </div>
  );
}
