"use client";

import React, { useState, useEffect, useCallback } from "react";
import Sidebar from "@/components/layout/Sidebar";
import Header from "@/components/layout/Header";
import FileGrid from "@/components/files/FileGrid";
import FileRowList from "@/components/files/FileRowList";
import { DeleteConfirmModal } from "@/components/modals/ActionModals";
import { fetchDirectory, searchFiles, deleteNode, restoreNode } from "@/lib/api";
import { FileNode } from "@/lib/types";
import { isMetadataFile } from "@/lib/utils";
import { Loader2 } from "lucide-react";

export default function TrashPage() {
  const [items, setItems] = useState<FileNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [deleteTarget, setDeleteTarget] = useState<{ item: FileNode; permanent: boolean } | null>(null);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const loadTrash = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchDirectory("/", true);
      const filtered = (data.items || []).filter((item) => !isMetadataFile(item.name));
      setItems(filtered);
    } catch (err) {
      console.error("Failed to load trash items:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadTrash();
    const handleUrlChange = () => {
      loadTrash();
    };
    window.addEventListener("nas_server_url_changed", handleUrlChange);
    return () => window.removeEventListener("nas_server_url_changed", handleUrlChange);
  }, [loadTrash]);

  const handleSearchChange = async (query: string) => {
    setSearchQuery(query);
    if (!query.trim()) {
      loadTrash();
      return;
    }
    setLoading(true);
    try {
      const results = await searchFiles(query.trim(), true);
      const filtered = (results || []).filter((item) => !isMetadataFile(item.name));
      setItems(filtered);
    } catch (err) {
      console.error("Failed to search trash:", err);
    } finally {
      setLoading(false);
    }
  };

  const handleRestore = async (item: FileNode) => {
    try {
      await restoreNode(item.id);
      loadTrash();
    } catch (err: any) {
      alert(err.message || "Failed to restore file");
    }
  };

  const handleDeletePermanent = async (item: FileNode) => {
    await deleteNode(item.id, true);
    loadTrash();
  };

  return (
    <div className="flex w-full h-screen overflow-hidden bg-[#08090d]">
      <Sidebar
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
      />

      <div className="flex-1 flex flex-col h-screen overflow-hidden">
        <Header
          breadcrumbs={[]}
          onNavigate={() => {}}
          searchQuery={searchQuery}
          onSearchChange={handleSearchChange}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          onOpenNewFolderModal={() => {}}
          onFilesSelected={() => {}}
          isTrashView={true}
          onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
        />

        <main className="flex-1 overflow-y-auto relative">
          {loading ? (
            <div className="flex flex-col items-center justify-center h-full min-h-[300px]">
              <Loader2 className="w-8 h-8 text-rose-400 animate-spin mb-3" />
              <p className="text-xs text-neutral-500 font-medium">Scanning Trash Bin...</p>
            </div>
          ) : viewMode === "grid" ? (
            <FileGrid
              items={items}
              isTrashView={true}
              onItemClick={() => {}}
              onPreview={() => {}}
              onRename={() => {}}
              onDelete={(item) => setDeleteTarget({ item, permanent: true })}
              onRestore={handleRestore}
            />
          ) : (
            <FileRowList
              items={items}
              isTrashView={true}
              onItemClick={() => {}}
              onPreview={() => {}}
              onRename={() => {}}
              onDelete={(item) => setDeleteTarget({ item, permanent: true })}
              onRestore={handleRestore}
            />
          )}
        </main>
      </div>

      <DeleteConfirmModal
        isOpen={!!deleteTarget}
        item={deleteTarget?.item || null}
        permanent={true}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDeletePermanent}
      />
    </div>
  );
}
