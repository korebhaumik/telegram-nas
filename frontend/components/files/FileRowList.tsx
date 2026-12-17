"use client";

import { formatBytes, formatDate, formatShortDate } from "@/lib/utils";
import FileIcon from "./FileIcon";
import FileActions from "./FileActions";
import { EmptyCollection, FileGridProps } from "./FileGrid";

export default function FileRowList({ items, isTrashView = false, onItemClick, ...actions }: FileGridProps) {
  if (!items?.length) return <EmptyCollection trash={isTrashView} />;
  return <div className="file-list">
    <div className="file-list-heading"><span>Name</span><span>Modified</span><span>Actions</span></div>
    {items.map(item => <div key={item.id} className="file-list-row">
      <button className="file-list-open" onClick={() => onItemClick(item)} aria-label={`${item.is_directory ? "Open folder" : "Preview"} ${item.name}`}><span className="list-icon"><FileIcon item={item} className="h-6 w-6 shrink-0" /></span><span className="list-name"><strong title={item.name}>{item.name}</strong><small>{item.is_directory ? "Folder" : formatBytes(item.size)}<span className="list-inline-date"> · {formatShortDate(item.updated_at || item.created_at)}</span></small></span></button>
      <span className="list-date">{formatDate(item.updated_at || item.created_at)}</span>
      <FileActions item={item} isTrashView={isTrashView} {...actions} />
    </div>)}
  </div>;
}
