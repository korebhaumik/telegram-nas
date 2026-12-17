"use client";

import { FolderOpen, ArrowUpRight } from "lucide-react";
import { FileNode } from "@/lib/types";
import { formatBytes, formatShortDate } from "@/lib/utils";
import FileIcon from "./FileIcon";
import FileActions from "./FileActions";

export interface FileGridProps {
  items: FileNode[];
  isTrashView?: boolean;
  onItemClick: (item: FileNode) => void;
  onPreview: (item: FileNode) => void;
  onRename: (item: FileNode) => void;
  onDelete: (item: FileNode, permanent: boolean) => void;
  onRestore?: (item: FileNode) => void;
}

export function EmptyCollection({ trash = false }: { trash?: boolean }) {
  return <div className="empty-collection"><div className="empty-icon"><FolderOpen size={32} strokeWidth={1.3} /></div><h3>{trash ? "Trash is empty" : "This folder is empty"}</h3><p>{trash ? "Files you delete land here first, so you can restore them until you empty them for good." : "Upload files or create a folder to get started. On desktop you can also drop files anywhere on this page."}</p></div>;
}

export default function FileGrid({ items, isTrashView = false, onItemClick, ...actions }: FileGridProps) {
  if (!items?.length) return <EmptyCollection trash={isTrashView} />;
  return <div className="file-grid">{items.map(item => <div key={item.id} className={`file-card ${item.is_directory ? "folder-card" : ""}`}>
    <div className="file-card-top"><span className="file-type-label">{item.is_directory ? "FOLDER" : item.name.split(".").length > 1 ? item.name.split(".").pop()?.slice(0, 12).toUpperCase() : "FILE"}</span><FileActions item={item} isTrashView={isTrashView} {...actions} /></div>
    <button className="file-card-open" onClick={() => onItemClick(item)} aria-label={`${item.is_directory ? "Open folder" : "Preview"} ${item.name}`}>
      <div className="file-art"><FileIcon item={item} className="h-12 w-12" /><span className="file-art-halo" /></div>
      <div className="file-card-info"><h3 title={item.name}>{item.name}</h3><p><span>{[item.is_directory ? "Folder" : formatBytes(item.size), formatShortDate(item.updated_at || item.created_at)].filter(Boolean).join(" · ")}</span><ArrowUpRight size={14} className="card-arrow" aria-hidden="true" /></p></div>
    </button>
  </div>)}</div>;
}
