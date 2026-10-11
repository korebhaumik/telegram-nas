"use client";

import React, { useState, useEffect, useCallback, useRef } from "react";
import Sidebar from "@/components/layout/Sidebar";
import Header from "@/components/layout/Header";
import VaultIntro from "@/components/layout/VaultIntro";
import FileGrid from "@/components/files/FileGrid";
import FileRowList from "@/components/files/FileRowList";
import DropZoneOverlay from "@/components/upload/DropZoneOverlay";
import UploadDrawer from "@/components/upload/UploadDrawer";
import MediaViewerModal from "@/components/preview/MediaViewerModal";
import { 
  NewFolderModal, 
  RenameModal, 
  DeleteConfirmModal 
} from "@/components/modals/ActionModals";
import { 
  fetchDirectory, 
  searchFiles, 
  createFolder, 
  renameNode, 
  deleteNode,
  getEffectiveApiUrl
} from "@/lib/api";
import { FileNode, BreadcrumbItem } from "@/lib/types";
import { isMetadataFile } from "@/lib/utils";
import { useUploadManager } from "@/hooks/useUploadManager";
import { Loader2, WifiOff, Server, RefreshCw } from "lucide-react";
import ServerConnectModal from "@/components/modals/ServerConnectModal";

export default function DashboardPage({ initialPath = "/" }: { initialPath?: string }) {
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [items, setItems] = useState<FileNode[]>([]);
  const [breadcrumbs, setBreadcrumbs] = useState<BreadcrumbItem[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [isNavigating, setIsNavigating] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [storageRefreshTrigger, setStorageRefreshTrigger] = useState(0);
  const [isConnectModalOpen, setIsConnectModalOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const isMountedRef = useRef(false);
  const requestRef = useRef<AbortController | null>(null);
  const queryRef = useRef("");

  // Modals state
  const [previewItem, setPreviewItem] = useState<FileNode | null>(null);
  const [renameTarget, setRenameTarget] = useState<FileNode | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ item: FileNode; permanent: boolean } | null>(null);
  const [isNewFolderOpen, setIsNewFolderOpen] = useState(false);

  // Load directory items
  const loadDirectory = useCallback(async (path: string, isInitial = false, query = queryRef.current) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    if (isInitial) {
      setInitialLoading(true);
    } else {
      setIsNavigating(true);
    }
    setLoadError(null);
    try {
      const data = query.trim()
        ? { items: await searchFiles(query.trim(), false, controller.signal), breadcrumbs: undefined }
        : await fetchDirectory(path, false, controller.signal);
      if (controller.signal.aborted) return;
      const filtered = (data.items || []).filter((item) => !isMetadataFile(item.name));
      setItems(filtered);
      if (data.breadcrumbs) setBreadcrumbs(data.breadcrumbs);
      setLoadError(null);
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      console.error("Failed to load directory:", err);
      setLoadError(err instanceof Error ? err.message : "Failed to load directory");
    } finally {
      if (!controller.signal.aborted) {
        setInitialLoading(false);
        setIsNavigating(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!isMountedRef.current) {
      isMountedRef.current = true;
      loadDirectory(currentPath, true);
    } else {
      loadDirectory(currentPath, false);
    }
  }, [currentPath, loadDirectory]);

  useEffect(() => () => requestRef.current?.abort(), []);

  useEffect(() => {
    const handleUrlChange = () => {
      queryRef.current = "";
      setSearchQuery("");
      setPreviewItem(null);
      setRenameTarget(null);
      setDeleteTarget(null);
      setCurrentPath("/");
      loadDirectory("/", false, "");
    };
    window.addEventListener("nas_server_url_changed", handleUrlChange);
    return () => window.removeEventListener("nas_server_url_changed", handleUrlChange);
  }, [currentPath, loadDirectory]);

  // Handle Search
  const handleSearchChange = (query: string) => {
    queryRef.current = query;
    setSearchQuery(query);
    void loadDirectory(currentPath, false, query);
  };

  // Upload Manager
  const handleUploadSuccess = useCallback((uploadedPath: string) => {
    if (uploadedPath === currentPath) loadDirectory(currentPath, false);
    setStorageRefreshTrigger((prev) => prev + 1);
  }, [currentPath, loadDirectory]);

  const { tasks, addFiles, cancelTask, clearCompleted } = useUploadManager({
    currentPath,
    onUploadSuccess: handleUploadSuccess,
  });

  // Navigation
  const handleNavigate = (path: string) => {
    queryRef.current = "";
    setSearchQuery("");
    if (currentPath === path) {
      loadDirectory(path, false);
    } else {
      setCurrentPath(path);
    }
  };

  const handleItemClick = (item: FileNode) => {
    if (item.is_directory) {
      handleNavigate(item.path);
    } else {
      setPreviewItem(item);
    }
  };

  // Create Folder
  const handleCreateFolder = async (folderName: string) => {
    const fullPath = currentPath === "/" ? `/${folderName}` : `${currentPath}/${folderName}`;
    await createFolder(fullPath);
    loadDirectory(currentPath, false);
  };

  // Rename
  const handleRename = async (nodeId: number, newName: string) => {
    await renameNode(nodeId, newName);
    loadDirectory(currentPath, false);
  };

  // Delete
  const handleDeleteConfirm = async (item: FileNode, permanent: boolean) => {
    await deleteNode(item.id, permanent);
    loadDirectory(currentPath, false);
    setStorageRefreshTrigger((prev) => prev + 1);
  };

  return (
    <div className="app-shell">
      {/* Sidebar Navigation */}
      <Sidebar
        currentPath={currentPath}
        onNavigate={handleNavigate}
        storageRefreshTrigger={storageRefreshTrigger}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
      />

      {/* Main Workspace Content */}
      <div className="workspace">
        <Header
          breadcrumbs={breadcrumbs}
          onNavigate={handleNavigate}
          searchQuery={searchQuery}
          onSearchChange={handleSearchChange}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          onOpenNewFolderModal={() => setIsNewFolderOpen(true)}
          onFilesSelected={addFiles}
          onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
        />

        <main className="workspace-main relative">
          <VaultIntro items={items} path={currentPath} query={searchQuery} loading={initialLoading} error={!!loadError} />
          <div className="section-heading"><h2>{searchQuery ? "Search results" : "Your collection"}</h2><span>{initialLoading || loadError ? "VAULT / EXPLORER" : `${items.length} items`}</span></div>
          {/* Subtle navigation loading progress bar */}
          {isNavigating && (
            <div className="absolute top-0 left-0 right-0 h-0.5 z-30 bg-gradient-to-r from-cyan-400 via-emerald-400 to-indigo-500 animate-pulse pointer-events-none" />
          )}

          {initialLoading ? (
            <div className="flex flex-col items-center justify-center h-full min-h-[300px]">
              <Loader2 className="w-8 h-8 text-cyan-400 animate-spin mb-3" />
              <p className="text-xs text-neutral-500 font-medium">Decrypting Vault Catalog...</p>
            </div>
          ) : loadError ? (
            <div className="flex flex-col items-center justify-center min-h-[400px] p-8 text-center select-none">
              <div className="w-14 h-14 rounded-2xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center text-rose-400 mb-4 shadow-lg shadow-rose-500/5">
                <WifiOff className="w-7 h-7" />
              </div>
              <h3 className="text-sm font-semibold text-white">
                Unable to Connect to Telegram-NAS Backend
              </h3>
              <p className="text-xs text-neutral-400 mt-1.5 max-w-md leading-relaxed">
                Could not reach the server at <code className="text-cyan-400 font-mono text-[11px] break-all">{getEffectiveApiUrl()}</code>.
                Make sure your backend engine is running and CORS is configured, or point to your remote server.
              </p>
              <div className="flex flex-wrap justify-center items-center gap-3 mt-5">
                <button
                  onClick={() => setIsConnectModalOpen(true)}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-medium text-black bg-gradient-to-r from-cyan-400 to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 transition-all shadow-md shadow-cyan-500/20"
                >
                  <Server className="w-3.5 h-3.5" />
                  <span>Configure Server URL</span>
                </button>
                <button
                  onClick={() => loadDirectory(currentPath, false)}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-medium text-neutral-300 hover:text-white bg-neutral-900/80 hover:bg-neutral-800 border border-white/10 transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              </div>
            </div>
          ) : (
            <div className={`transition-opacity duration-150 ${isNavigating ? "opacity-40 pointer-events-none" : "opacity-100"}`}>
              {viewMode === "grid" ? (
                <FileGrid
                  items={items}
                  onItemClick={handleItemClick}
                  onPreview={(item) => setPreviewItem(item)}
                  onRename={(item) => setRenameTarget(item)}
                  onDelete={(item, permanent) => setDeleteTarget({ item, permanent })}
                />
              ) : (
                <FileRowList
                  items={items}
                  onItemClick={handleItemClick}
                  onPreview={(item) => setPreviewItem(item)}
                  onRename={(item) => setRenameTarget(item)}
                  onDelete={(item, permanent) => setDeleteTarget({ item, permanent })}
                />
              )}
            </div>
          )}
        </main>
      </div>

      {/* Global Drag & Drop Overlay */}
      <DropZoneOverlay onFilesDropped={addFiles} />

      {/* Floating Upload Queue Drawer */}
      <UploadDrawer
        tasks={tasks}
        onCancelTask={cancelTask}
        onClearCompleted={clearCompleted}
      />

      {/* Media Preview Modal */}
      <MediaViewerModal
        item={previewItem}
        onClose={() => setPreviewItem(null)}
      />

      {/* Action Modals */}
      <NewFolderModal
        isOpen={isNewFolderOpen}
        onClose={() => setIsNewFolderOpen(false)}
        onCreate={handleCreateFolder}
      />

      <RenameModal
        isOpen={!!renameTarget}
        item={renameTarget}
        onClose={() => setRenameTarget(null)}
        onRename={handleRename}
      />

      <DeleteConfirmModal
        isOpen={!!deleteTarget}
        item={deleteTarget?.item || null}
        permanent={deleteTarget?.permanent || false}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDeleteConfirm}
      />

      <ServerConnectModal
        isOpen={isConnectModalOpen}
        onClose={() => setIsConnectModalOpen(false)}
        onConnected={() => loadDirectory(currentPath)}
      />
    </div>
  );
}
