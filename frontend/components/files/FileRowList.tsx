"use client";

import React from "react";
import { Eye, Download, Edit2, Trash2, RotateCcw, FolderOpen } from "lucide-react";
import { FileNode } from "@/lib/types";
import { formatBytes, formatDate } from "@/lib/utils";
import FileIcon from "./FileIcon";
import { getDownloadUrl } from "@/lib/api";

interface FileRowListProps {
  items: FileNode[];
  isTrashView?: boolean;
  onItemClick: (item: FileNode) => void;
  onPreview: (item: FileNode) => void;
  onRename: (item: FileNode) => void;
  onDelete: (item: FileNode, permanent: boolean) => void;
  onRestore?: (item: FileNode) => void;
}

export default function FileRowList({
  items,
  isTrashView = false,
  onItemClick,
  onPreview,
  onRename,
  onDelete,
  onRestore,
}: FileRowListProps) {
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
    <div className="p-3 sm:p-6">
      <div className="rounded-xl border border-white/5 overflow-hidden bg-neutral-900/20 backdrop-blur-md">
        {/* Table Header */}
        <div className="flex items-center justify-between px-3 sm:px-4 py-2 sm:py-2.5 bg-neutral-950/40 text-[10px] sm:text-[11px] font-semibold text-neutral-400 uppercase tracking-wider border-b border-white/5 select-none gap-2">
          <div className="flex-1 min-w-0">Name</div>
          <div className="w-16 sm:w-20 shrink-0 text-right font-mono">Size</div>
          <div className="hidden md:block w-32 shrink-0 text-right">Date Modified</div>
          <div className="w-28 sm:w-32 shrink-0 text-right pr-1">Actions</div>
        </div>

        {/* Rows */}
        <div className="divide-y divide-white/5">
          {items.map((item) => (
            <div
              key={item.id}
              onClick={() => onItemClick(item)}
              className="flex items-center justify-between px-3 sm:px-4 py-2 sm:py-2.5 text-xs hover:bg-white/[0.03] transition-colors cursor-pointer group select-none gap-2"
            >
              {/* Name & Icon */}
              <div className="flex-1 min-w-0 flex items-center gap-2 sm:gap-3 pr-2">
                <FileIcon item={item} className="w-4 h-4 shrink-0" />
                <span className="font-medium text-neutral-200 group-hover:text-white truncate" title={item.name}>
                  {item.name}
                </span>
              </div>

              {/* Size */}
              <div className="w-16 sm:w-20 shrink-0 text-right text-neutral-400 font-mono text-[11px]">
                {item.is_directory ? "Folder" : formatBytes(item.size)}
              </div>

              {/* Date (hidden on mobile & tablet) */}
              <div className="hidden md:block w-32 shrink-0 text-right text-neutral-400 text-[11px]">
                {formatDate(item.updated_at || item.created_at)}
              </div>

              {/* Action Toolbar */}
              <div 
                className="w-28 sm:w-32 shrink-0 flex items-center justify-end gap-0.5 sm:gap-1"
                onClick={(e) => e.stopPropagation()}
              >
                {!item.is_directory && !isTrashView && (
                  <button
                    onClick={() => onPreview(item)}
                    className="w-6 h-6 sm:w-7 sm:h-7 shrink-0 flex items-center justify-center text-neutral-400 hover:text-cyan-400 hover:bg-white/10 rounded-lg transition-colors"
                    title="Preview"
                  >
                    <Eye className="w-3.5 h-3.5" />
                  </button>
                )}

                {!item.is_directory && !isTrashView && (
                  <a
                    href={getDownloadUrl(item.id, item.revision)}
                    download
                    className="w-6 h-6 sm:w-7 sm:h-7 shrink-0 flex items-center justify-center text-neutral-400 hover:text-emerald-400 hover:bg-white/10 rounded-lg transition-colors"
                    title="Download"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </a>
                )}

                {!isTrashView && (
                  <button
                    onClick={() => onRename(item)}
                    className="w-6 h-6 sm:w-7 sm:h-7 shrink-0 flex items-center justify-center text-neutral-400 hover:text-amber-400 hover:bg-white/10 rounded-lg transition-colors"
                    title="Rename"
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                  </button>
                )}

                {isTrashView && onRestore && (
                  <button
                    onClick={() => onRestore(item)}
                    className="w-6 h-6 sm:w-7 sm:h-7 shrink-0 flex items-center justify-center text-neutral-400 hover:text-emerald-400 hover:bg-white/10 rounded-lg transition-colors"
                    title="Restore"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                )}

                <button
                  onClick={() => onDelete(item, isTrashView)}
                  className="w-6 h-6 sm:w-7 sm:h-7 shrink-0 flex items-center justify-center text-neutral-400 hover:text-rose-400 hover:bg-white/10 rounded-lg transition-colors"
                  title={isTrashView ? "Permanent Delete" : "Move to Trash"}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
