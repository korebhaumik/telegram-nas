"use client";

import React, { useRef } from "react";
import { FolderPlus, UploadCloud, LayoutGrid, List, Search, X, ChevronRight, Home, Menu } from "lucide-react";
import { BreadcrumbItem } from "@/lib/types";

interface HeaderProps {
  breadcrumbs: BreadcrumbItem[];
  onNavigate: (path: string) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  viewMode: "grid" | "list";
  onViewModeChange: (mode: "grid" | "list") => void;
  onOpenNewFolderModal: () => void;
  onFilesSelected: (files: File[]) => void;
  isTrashView?: boolean;
  onOpenMobileSidebar?: () => void;
}

export default function Header({ breadcrumbs, onNavigate, searchQuery, onSearchChange, viewMode, onViewModeChange, onOpenNewFolderModal, onFilesSelected, isTrashView = false, onOpenMobileSidebar }: HeaderProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  return (
    <header className="workspace-header">
      <div className="header-location">
        {onOpenMobileSidebar && <button onClick={onOpenMobileSidebar} className="icon-button md:hidden" aria-label="Open navigation"><Menu size={20} /></button>}
        <nav aria-label="Folder breadcrumbs" className="breadcrumb-trail">
          <button onClick={() => onNavigate("/")} aria-label={isTrashView ? "Trash root" : "Vault root"}><Home size={16} /><span>{isTrashView ? "Trash" : "My vault"}</span></button>
          {breadcrumbs.filter(crumb => crumb.path !== "/").map(crumb => <React.Fragment key={crumb.path}><ChevronRight size={14} /><button onClick={() => onNavigate(crumb.path)} title={crumb.name}>{crumb.name}</button></React.Fragment>)}
        </nav>
      </div>
      <div className="header-search">
        <Search size={18} aria-hidden="true" />
        <input aria-label={isTrashView ? "Search trash" : "Search vault"} type="search" value={searchQuery} onChange={e => onSearchChange(e.target.value)} placeholder={isTrashView ? "Search deleted files…" : "Find something in your vault…"} />
        {searchQuery && <button className="icon-button" onClick={() => onSearchChange("")} aria-label="Clear search"><X size={16} /></button>}
      </div>
      <div className="header-actions">
        {!isTrashView && <>
          <button onClick={onOpenNewFolderModal} className="secondary-button" title="Create new folder"><FolderPlus size={18} /><span>New folder</span></button>
          <button onClick={() => fileInputRef.current?.click()} className="primary-button"><UploadCloud size={18} /><span>Upload files</span></button>
          <input type="file" ref={fileInputRef} multiple className="hidden" onChange={e => { if (e.target.files?.length) { onFilesSelected(Array.from(e.target.files)); e.target.value = ""; } }} />
        </>}
        <div className="view-switch" role="group" aria-label="File view">
          <button onClick={() => onViewModeChange("grid")} aria-label="Grid view" aria-pressed={viewMode === "grid"}><LayoutGrid size={18} /></button>
          <button onClick={() => onViewModeChange("list")} aria-label="List view" aria-pressed={viewMode === "list"}><List size={18} /></button>
        </div>
      </div>
    </header>
  );
}
