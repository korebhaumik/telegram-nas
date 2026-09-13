"use client";

import React, { useRef } from "react";
import { 
  FolderPlus, 
  UploadCloud, 
  LayoutGrid, 
  List, 
  Search, 
  X, 
  ChevronRight, 
  Home,
  Menu
} from "lucide-react";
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

export default function Header({
  breadcrumbs,
  onNavigate,
  searchQuery,
  onSearchChange,
  viewMode,
  onViewModeChange,
  onOpenNewFolderModal,
  onFilesSelected,
  isTrashView = false,
  onOpenMobileSidebar,
}: HeaderProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onFilesSelected(Array.from(e.target.files));
      e.target.value = "";
    }
  };

  return (
    <header className="h-16 px-3 sm:px-6 flex items-center justify-between border-b border-white/5 bg-neutral-950/40 backdrop-blur-md sticky top-0 z-20 gap-2">
      {/* Left: Mobile Hamburger & Breadcrumb Trail Pill */}
      <div className="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto py-1 scrollbar-none">
        {onOpenMobileSidebar && (
          <button
            type="button"
            onClick={onOpenMobileSidebar}
            className="md:hidden p-1.5 -ml-1 rounded-lg text-neutral-400 hover:text-white hover:bg-white/5 transition-colors shrink-0"
            title="Open Menu"
          >
            <Menu className="w-5 h-5" />
          </button>
        )}

        {isTrashView ? (
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-rose-500/10 border border-rose-500/20 text-xs font-medium text-rose-400 shrink-0">
            <span>🗑️ Trash Bin</span>
          </div>
        ) : (
          <nav className="flex items-center gap-1 text-xs whitespace-nowrap">
            <button
              onClick={() => onNavigate("/")}
              className="flex items-center gap-1 px-2 sm:px-2.5 py-1.5 rounded-lg text-neutral-400 hover:text-neutral-100 hover:bg-white/[0.04] transition-all font-medium shrink-0"
            >
              <Home className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Root</span>
            </button>

            {breadcrumbs &&
              breadcrumbs
                .filter((crumb) => crumb.path !== "/")
                .map((crumb) => (
                  <React.Fragment key={crumb.path}>
                    <ChevronRight className="w-3.5 h-3.5 text-neutral-600 shrink-0" />
                    <button
                      onClick={() => onNavigate(crumb.path)}
                      className="px-2 sm:px-2.5 py-1.5 rounded-lg text-neutral-300 hover:text-white hover:bg-white/[0.04] transition-all font-medium truncate max-w-[100px] sm:max-w-[160px]"
                      title={crumb.name}
                    >
                      {crumb.name}
                    </button>
                  </React.Fragment>
                ))}
          </nav>
        )}
      </div>

      {/* Right: Actions (Search, New Folder, Upload, View Switcher) */}
      <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
        {/* Search Bar */}
        <div className="relative flex items-center">
          <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2.5 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search..."
            className="w-24 sm:w-40 md:w-48 focus:w-36 sm:focus:w-56 md:focus:w-64 transition-all duration-200 pl-7 sm:pl-8 pr-6 sm:pr-7 py-1.5 text-xs rounded-lg bg-neutral-900/60 border border-white/5 text-neutral-200 placeholder-neutral-500 focus:outline-none focus:border-cyan-500/40 focus:ring-1 focus:ring-cyan-500/40"
          />
          {searchQuery && (
            <button
              onClick={() => onSearchChange("")}
              className="absolute right-2 text-neutral-500 hover:text-neutral-300"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {!isTrashView && (
          <>
            {/* New Folder Button */}
            <button
              onClick={onOpenNewFolderModal}
              className="flex items-center gap-1 sm:gap-1.5 px-2 sm:px-3 py-1.5 rounded-lg text-xs font-medium text-neutral-300 hover:text-white bg-neutral-900/50 hover:bg-neutral-800/80 border border-white/5 transition-all"
              title="Create new folder"
            >
              <FolderPlus className="w-3.5 h-3.5 text-neutral-400" />
              <span className="hidden sm:inline">+ Folder</span>
              <span className="sm:hidden font-semibold">+</span>
            </button>

            {/* Upload Button */}
            <button
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center gap-1 sm:gap-1.5 px-2.5 sm:px-3.5 py-1.5 rounded-lg text-xs font-medium text-black bg-gradient-to-r from-cyan-400 to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 transition-all shadow-[0_0_15px_rgba(6,182,212,0.35)] cursor-pointer"
              title="Upload files"
            >
              <UploadCloud className="w-3.5 h-3.5 text-black" />
              <span className="hidden sm:inline">Upload</span>
            </button>

            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileInputChange}
              multiple
              className="hidden"
            />
          </>
        )}

        {/* View Switcher (Grid vs List) */}
        <div className="flex items-center p-0.5 rounded-lg bg-neutral-900/60 border border-white/5">
          <button
            onClick={() => onViewModeChange("grid")}
            className={`p-1.5 rounded-md transition-all ${
              viewMode === "grid"
                ? "bg-white/10 text-white shadow-sm"
                : "text-neutral-500 hover:text-neutral-300"
            }`}
            title="Grid View"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => onViewModeChange("list")}
            className={`p-1.5 rounded-md transition-all ${
              viewMode === "list"
                ? "bg-white/10 text-white shadow-sm"
                : "text-neutral-500 hover:text-neutral-300"
            }`}
            title="List View"
          >
            <List className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </header>
  );
}
