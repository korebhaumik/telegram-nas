"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import Sidebar from "@/components/layout/Sidebar";
import Header from "@/components/layout/Header";
import FileGrid from "@/components/files/FileGrid";
import FileRowList from "@/components/files/FileRowList";
import { DeleteConfirmModal } from "@/components/modals/ActionModals";
import { fetchDirectory, fetchTrashDirectory, searchFiles, deleteNode, restoreNode, AuthRequiredError } from "@/lib/api";
import SignInPanel from "@/components/auth/SignInPanel";
import ServerConnectModal from "@/components/modals/ServerConnectModal";
import { FileNode } from "@/lib/types";
import { isMetadataFile } from "@/lib/utils";
import { Loader2 } from "lucide-react";

export default function TrashPage() {
  const [items, setItems] = useState<FileNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [isConnectModalOpen, setIsConnectModalOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [folders, setFolders] = useState<FileNode[]>([]);
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [deleteTarget, setDeleteTarget] = useState<FileNode | null>(null);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(null);
    setNeedsSignIn(false);
    try {
      const nodes = searchQuery.trim() ? await searchFiles(searchQuery, true, controller.signal)
        : folders.length ? (await fetchTrashDirectory(folders[folders.length-1].id, controller.signal)).items
        : (await fetchDirectory("/", true, controller.signal)).items;
      if (!controller.signal.aborted) setItems(nodes.filter(n => !isMetadataFile(n.name)));
    } catch (exc) {
      if (controller.signal.aborted) return;
      if (exc instanceof AuthRequiredError) setNeedsSignIn(true);
      else setError(exc instanceof Error ? exc.message : "Failed to load trash");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [folders, searchQuery]);

  useEffect(() => {
    let disposed = false;
    queueMicrotask(() => { if (!disposed) void load(); });
    return () => { disposed = true; request.current?.abort(); };
  }, [load, revision]);
  useEffect(() => {
    const reset = () => { setFolders([]); setSearchQuery(""); setDeleteTarget(null); setRevision(r => r+1); };
    window.addEventListener("nas_server_url_changed", reset);
    return () => window.removeEventListener("nas_server_url_changed", reset);
  }, []);

  const restore = async (item: FileNode) => {
    try { await restoreNode(item.id); setRevision(r => r+1); }
    catch (exc) { alert(exc instanceof Error ? exc.message : "Restore failed"); }
  };
  const props = {
    items, isTrashView: true,
    onItemClick: (item: FileNode) => { if (item.is_directory) { setSearchQuery(""); setFolders(prev => [...prev, item]); } },
    onPreview: () => {}, onRename: () => {},
    onDelete: (item: FileNode) => setDeleteTarget(item), onRestore: restore,
  };

  return (
    <div className="app-shell">
      <Sidebar storageRefreshTrigger={revision} mobileOpen={mobileSidebarOpen} onCloseMobile={() => setMobileSidebarOpen(false)} />
      <div className="workspace">
        <Header breadcrumbs={[{ id: 0, name: "Trash", path: "/" }, ...folders.map(n => ({ id: n.id, name: n.name, path: n.path }))]}
          onNavigate={path => { setSearchQuery(""); setFolders(prev => path === "/" ? [] : prev.slice(0, prev.findIndex(n => n.path === path)+1)); }}
          searchQuery={searchQuery} onSearchChange={setSearchQuery} viewMode={viewMode} onViewModeChange={setViewMode}
          onOpenNewFolderModal={() => {}} onFilesSelected={() => {}} isTrashView onOpenMobileSidebar={() => setMobileSidebarOpen(true)} />
        <main className="workspace-main">
          <div className="section-heading"><h2>{searchQuery ? `Results for “${searchQuery}” in Trash` : folders.length ? folders[folders.length - 1].name : "Trash"}</h2>{!loading && !error && !needsSignIn && <span>{items.length ? `${items.length} item${items.length === 1 ? "" : "s"}` : "Empty"}</span>}</div>
          {loading ? <div className="p-12 flex justify-center"><Loader2 className="w-7 h-7 text-cyan-400 animate-spin" /></div>
            : needsSignIn ? <SignInPanel onChangeServer={() => setIsConnectModalOpen(true)} />
            : error ? <div role="alert" className="mx-[18px] md:mx-8 p-4 rounded-2xl border border-rose-500/20 bg-rose-500/5 text-sm text-rose-300 flex flex-wrap items-center justify-between gap-3">{error}<button className="secondary-button" onClick={() => void load()}>Retry</button></div>
            : viewMode === "grid" ? <FileGrid {...props} /> : <FileRowList {...props} />}
        </main>
      </div>
      <ServerConnectModal isOpen={isConnectModalOpen} onClose={() => setIsConnectModalOpen(false)} />
      <DeleteConfirmModal isOpen={!!deleteTarget} item={deleteTarget} permanent onClose={() => setDeleteTarget(null)}
        onConfirm={async item => { await deleteNode(item.id, true); setRevision(r => r+1); }} />
    </div>
  );
}
