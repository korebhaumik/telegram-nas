"use client";

import { useEffect, useRef } from "react";
import { MoreHorizontal, Eye, Download, Pencil, Trash2, RotateCcw } from "lucide-react";
import { FileNode } from "@/lib/types";
import { getDownloadUrl } from "@/lib/api";

export interface FileActionsProps {
  item: FileNode;
  isTrashView?: boolean;
  onPreview: (item: FileNode) => void;
  onRename: (item: FileNode) => void;
  onDelete: (item: FileNode, permanent: boolean) => void;
  onRestore?: (item: FileNode) => void;
}

export default function FileActions({ item, isTrashView = false, onPreview, onRename, onDelete, onRestore }: FileActionsProps) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => { if (ref.current && !ref.current.contains(event.target as Node)) ref.current.open = false; };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && ref.current?.open) { ref.current.open = false; ref.current.querySelector("summary")?.focus(); event.stopPropagation(); } };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", escape); };
  }, []);
  const act = (fn: () => void) => { if (ref.current) ref.current.open = false; fn(); };
  return (
    <details ref={ref} className="file-actions" onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
      <summary aria-label={`Actions for ${item.name}`} title="File actions"><MoreHorizontal size={20} /></summary>
      <div className="file-action-menu">
        {!isTrashView && !item.is_directory && <><button onClick={() => act(() => onPreview(item))}><Eye size={16} />Preview</button><a href={getDownloadUrl(item.id, item.revision)} download onClick={() => act(() => {})}><Download size={16} />Download</a></>}
        {!isTrashView && <button onClick={() => act(() => onRename(item))}><Pencil size={16} />Rename</button>}
        {isTrashView && onRestore && <button onClick={() => act(() => onRestore(item))}><RotateCcw size={16} />Restore</button>}
        <button className="destructive-action" onClick={() => act(() => onDelete(item, isTrashView))}><Trash2 size={16} />{isTrashView ? "Delete forever" : "Move to trash"}</button>
      </div>
    </details>
  );
}
