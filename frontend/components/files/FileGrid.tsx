"use client";

import { FolderOpen, ArrowUpRight } from "lucide-react";
import { FileNode } from "@/lib/types";
import { formatBytes } from "@/lib/utils";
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
  return <div className="empty-collection"><div className="empty-icon"><FolderOpen size={32} strokeWidth={1.3} /></div><h3>{trash ? "Nothing left behind." : "Space for something great."}</h3><p>{trash ? "Deleted files appear here. You can restore them whenever you need." : "Upload your first file or create a folder to get started. On desktop, you can drop files right here."}</p></div>;
}

export default function FileGrid({ items, isTrashView = false, onItemClick, ...actions }: FileGridProps) {
  if (!items?.length) return <EmptyCollection trash={isTrashView} />;
  return <div className="file-grid">{items.map(item => <div key={item.id} className={`file-card ${item.is_directory ? "folder-card" : ""}`}>
    <div className="file-card-top"><span className="file-type-label">{item.is_directory ? "DIRECTORY" : item.name.split(".").length > 1 ? item.name.split(".").pop()?.slice(0, 12).toUpperCase() : "FILE"}</span><FileActions item={item} isTrashView={isTrashView} {...actions} /></div>
    <button className="file-card-open" onClick={() => onItemClick(item)} aria-label={`${item.is_directory ? "Open folder" : "Preview"} ${item.name}`}>
      <div className="file-art"><FileIcon item={item} className="h-12 w-12" /><span className="file-art-halo" /></div>
      <div className="file-card-info"><h3 title={item.name}>{item.name}</h3><p>{item.is_directory ? "Explore folder" : formatBytes(item.size)}<ArrowUpRight size={14} /></p></div>
    </button>
  </div>)}</div>;
}
