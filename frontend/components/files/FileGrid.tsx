"use client";

import React from "react";
import { Eye, Download, Edit2, Trash2, RotateCcw, FolderOpen } from "lucide-react";
import { FileNode } from "@/lib/types";
import { formatBytes } from "@/lib/utils";
import FileIcon from "./FileIcon";
import { getDownloadUrl } from "@/lib/api";

interface FileGridProps {
  items: FileNode[];
  isTrashView?: boolean;
  onItemClick: (item: FileNode) => void;
  onPreview: (item: FileNode) => void;
  onRename: (item: FileNode) => void;
  onDelete: (item: FileNode, permanent: boolean) => void;
  onRestore?: (item: FileNode) => void;
}

export default function FileGrid({
  items,
  isTrashView = false,
  onItemClick,
  onPreview,
  onRename,
  onDelete,
  onRestore,
}: FileGridProps) {
  if (!items || items.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[260px] sm:min-h-[380px] p-6 sm:p-12 text-center select-none">
        <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl bg-neutral-900/50 border border-white/5 flex items-center justify-center text-neutral-600 mb-4 shadow-inner">
          <FolderOpen className="w-7 h-7 sm:w-8 sm:h-8 text-neutral-500" />
        </div>
        <h3 className="text-sm font-semibold text-neutral-200">
          {isTrashView ? "Trash is clean" : "This directory is empty"}
        </h3>
        <p className="text-xs text-neutral-400 mt-1.5 max-w-sm leading-relaxed">
          {isTrashView
            ? "Deleted items will appear here before being permanently purged from Telegram."
            : "Drag and drop any files into this window to encrypt with AES-256 and store on Telegram."}
        </p>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-2.5 sm:gap-3.5 p-3 sm:p-6">
      {items.map((item) => (
        <div
          key={item.id}
          onClick={() => onItemClick(item)}
          className="group relative p-2.5 sm:p-3.5 rounded-xl glass-card flex flex-col justify-between cursor-pointer select-none transition-all duration-200 hover:-translate-y-1"
        >
          {/* Top: Icon & Hover Actions */}
          <div className="flex items-start justify-between">
            <div className="p-2 sm:p-2.5 rounded-lg bg-neutral-900/60 border border-white/5 group-hover:border-cyan-500/30 transition-colors">
              <FileIcon item={item} className="w-6 h-6 sm:w-7 sm:h-7" />
            </div>

            {/* Quick Action Floating Pill */}
            <div 
              onClick={(e) => e.stopPropagation()}
              className="opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity duration-150 flex items-center gap-0.5 bg-neutral-950/90 sm:bg-neutral-950/80 backdrop-blur-md p-1 rounded-lg border border-white/10 shadow-lg"
            >
              {!item.is_directory && !isTrashView && (
                <button
                  onClick={() => onPreview(item)}
                  className="p-1 text-neutral-400 hover:text-cyan-400 hover:bg-white/10 rounded transition-colors"
                  title="Preview"
                >
                  <Eye className="w-3.5 h-3.5" />
                </button>
              )}

              {!item.is_directory && !isTrashView && (
                <a
                  href={getDownloadUrl(item.id, item.revision)}
                  download
                  className="p-1 text-neutral-400 hover:text-emerald-400 hover:bg-white/10 rounded transition-colors"
                  title="Download"
                >
                  <Download className="w-3.5 h-3.5" />
                </a>
              )}

              {!isTrashView && (
                <button
                  onClick={() => onRename(item)}
                  className="p-1 text-neutral-400 hover:text-amber-400 hover:bg-white/10 rounded transition-colors"
                  title="Rename"
                >
                  <Edit2 className="w-3.5 h-3.5" />
                </button>
              )}

              {isTrashView && onRestore && (
                <button
                  onClick={() => onRestore(item)}
                  className="p-1 text-neutral-400 hover:text-emerald-400 hover:bg-white/10 rounded transition-colors"
                  title="Restore"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              )}

              <button
                onClick={() => onDelete(item, isTrashView)}
                className="p-1 text-neutral-400 hover:text-rose-400 hover:bg-white/10 rounded transition-colors"
                title={isTrashView ? "Permanent Delete" : "Move to Trash"}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Bottom: Name & Metadata */}
          <div className="mt-3.5">
            <p 
              className="text-xs font-medium text-neutral-200 group-hover:text-white truncate"
              title={item.name}
            >
              {item.name}
            </p>
            <div className="flex items-center justify-between text-[11px] text-neutral-400 mt-1 font-mono">
              <span>{item.is_directory ? "Folder" : formatBytes(item.size)}</span>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
