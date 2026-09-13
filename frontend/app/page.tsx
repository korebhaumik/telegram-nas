"use client";

import React, { useState, useEffect, useCallback } from "react";
import Sidebar from "@/components/layout/Sidebar";
import Header from "@/components/layout/Header";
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
  deleteNode 
} from "@/lib/api";
import { FileNode, BreadcrumbItem } from "@/lib/types";
import { isMetadataFile } from "@/lib/utils";
import { useUploadManager } from "@/hooks/useUploadManager";
import { Loader2 } from "lucide-react";

export default function DashboardPage({ initialPath = "/" }: { initialPath?: string }) {
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [items, setItems] = useState<FileNode[]>([]);
  const [breadcrumbs, setBreadcrumbs] = useState<BreadcrumbItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [storageRefreshTrigger, setStorageRefreshTrigger] = useState(0);

  // Modals state
  const [previewItem, setPreviewItem] = useState<FileNode | null>(null);
  const [renameTarget, setRenameTarget] = useState<FileNode | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ item: FileNode; permanent: boolean } | null>(null);
  const [isNewFolderOpen, setIsNewFolderOpen] = useState(false);

  // Load directory items
  const loadDirectory = useCallback(async (path: string) => {
    setLoading(true);
    try {
      const data = await fetchDirectory(path);
      const filtered = (data.items || []).filter((item) => !isMetadataFile(item.name));
      setItems(filtered);
      setBreadcrumbs(data.breadcrumbs);
      setCurrentPath(path);
    } catch (err) {
      console.error("Failed to load directory:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadDirectory(currentPath);
  }, [currentPath, loadDirectory]);

  // Handle Search
  const handleSearchChange = async (query: string) => {
    setSearchQuery(query);
    if (!query.trim()) {
      loadDirectory(currentPath);
      return;
    }
    setLoading(true);
    try {
      const results = await searchFiles(query.trim());
      const filtered = (results || []).filter((item) => !isMetadataFile(item.name));
      setItems(filtered);
    } catch (err) {
      console.error("Failed to search:", err);
    } finally {
      setLoading(false);
    }
  };

  // Upload Manager
  const handleUploadSuccess = useCallback(() => {
    loadDirectory(currentPath);
    setStorageRefreshTrigger((prev) => prev + 1);
  }, [currentPath, loadDirectory]);

  const { tasks, addFiles, cancelTask, clearCompleted } = useUploadManager({
    currentPath,
    onUploadSuccess: handleUploadSuccess,
  });

  // Navigation
  const handleNavigate = (path: string) => {
    setSearchQuery("");
    loadDirectory(path);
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
    loadDirectory(currentPath);
  };

  // Rename
  const handleRename = async (nodeId: number, newName: string) => {
    await renameNode(nodeId, newName);
    loadDirectory(currentPath);
  };

  // Delete
  const handleDeleteConfirm = async (item: FileNode, permanent: boolean) => {
    await deleteNode(item.id, permanent);
    loadDirectory(currentPath);
    setStorageRefreshTrigger((prev) => prev + 1);
  };

  return (
    <div className="flex w-full h-screen overflow-hidden bg-[#08090d]">
      {/* Sidebar */}
      <Sidebar
        currentPath={currentPath}
        onNavigate={handleNavigate}
        storageRefreshTrigger={storageRefreshTrigger}
      />

      {/* Main Workspace Content */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden">
        <Header
          breadcrumbs={breadcrumbs}
          onNavigate={handleNavigate}
          searchQuery={searchQuery}
          onSearchChange={handleSearchChange}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          onOpenNewFolderModal={() => setIsNewFolderOpen(true)}
          onFilesSelected={addFiles}
        />

        <main className="flex-1 overflow-y-auto relative">
          {loading ? (
            <div className="flex flex-col items-center justify-center h-full min-h-[300px]">
              <Loader2 className="w-8 h-8 text-cyan-400 animate-spin mb-3" />
              <p className="text-xs text-neutral-500 font-medium">Decrypting Vault Catalog...</p>
            </div>
          ) : viewMode === "grid" ? (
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
    </div>
  );
}
