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
      <div className="flex flex-col items-center justify-center min-h-[380px] p-12 text-center select-none">
        <div className="w-16 h-16 rounded-2xl bg-neutral-900/50 border border-white/5 flex items-center justify-center text-neutral-600 mb-4 shadow-inner">
          <FolderOpen className="w-8 h-8 text-neutral-500" />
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
    <div className="p-6">
      <div className="rounded-xl border border-white/5 overflow-hidden bg-neutral-900/20 backdrop-blur-md">
        {/* Table Header */}
        <div className="grid grid-cols-12 px-4 py-2.5 bg-neutral-950/40 text-[11px] font-semibold text-neutral-400 uppercase tracking-wider border-b border-white/5 select-none">
          <div className="col-span-6">Name</div>
          <div className="col-span-2">Size</div>
          <div className="col-span-2">Date Modified</div>
          <div className="col-span-2 text-right">Actions</div>
        </div>

        {/* Rows */}
        <div className="divide-y divide-white/5">
          {items.map((item) => (
            <div
              key={item.id}
              onClick={() => onItemClick(item)}
              className="grid grid-cols-12 items-center px-4 py-2.5 text-xs hover:bg-white/[0.03] transition-colors cursor-pointer group select-none"
            >
              {/* Name & Icon */}
              <div className="col-span-6 flex items-center gap-3 pr-2 min-w-0">
                <FileIcon item={item} className="w-4 h-4 shrink-0" />
                <span className="font-medium text-neutral-200 group-hover:text-white truncate" title={item.name}>
                  {item.name}
                </span>
              </div>

              {/* Size */}
              <div className="col-span-2 text-neutral-400 font-mono text-[11px]">
                {item.is_directory ? "Folder" : formatBytes(item.size)}
              </div>

              {/* Date */}
              <div className="col-span-2 text-neutral-400 text-[11px]">
                {formatDate(item.updated_at || item.created_at)}
              </div>

              {/* Action Toolbar */}
              <div 
                className="col-span-2 flex items-center justify-end gap-1"
                onClick={(e) => e.stopPropagation()}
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
                    href={getDownloadUrl(item.id)}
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
          ))}
        </div>
      </div>
    </div>
  );
}
