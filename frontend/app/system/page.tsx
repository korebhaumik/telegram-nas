"use client";

import React, { useState, useEffect, useRef } from "react";
import Sidebar from "@/components/layout/Sidebar";
import { 
  Activity, 
  ShieldCheck, 
  HardDrive, 
  Layers, 
  Trash2, 
  Clock, 
  Cpu, 
  FolderTree, 
  Check, 
  Copy,
  RefreshCw,
  Lock,
  Server,
  Settings2,
  Menu
} from "lucide-react";
import { fetchSystemStats, clearCache, getEffectiveApiUrl, isCustomServerUrlSet, getFinderMountUrl } from "@/lib/api";
import { SystemStatsResponse } from "@/lib/types";
import { formatBytes } from "@/lib/utils";
import ServerConnectModal from "@/components/modals/ServerConnectModal";

export default function SystemPage() {
  const [stats, setStats] = useState<SystemStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [clearingCache, setClearingCache] = useState(false);
  const [copied, setCopied] = useState(false);
  const [cacheClearedSuccess, setCacheClearedSuccess] = useState(false);
  const [isConnectModalOpen, setIsConnectModalOpen] = useState(false);
  const [effectiveUrl, setEffectiveUrl] = useState("");
  const [customServerActive, setCustomServerActive] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [statsRevision, setStatsRevision] = useState(0);
  const request = useRef<AbortController | null>(null);

  const loadStats = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    try {
      const data = await fetchSystemStats(controller.signal);
      if (!controller.signal.aborted) setStats(data);
    } catch (err) {
      if (controller.signal.aborted) return;
      console.error("Failed to fetch system telemetry:", err);
      setStats(null);
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
        setEffectiveUrl(getEffectiveApiUrl());
        setCustomServerActive(isCustomServerUrlSet());
      }
    }
  };

  useEffect(() => {
    let disposed = false;
    queueMicrotask(() => { if (!disposed) void loadStats(); });
    const handleUrlChange = () => {
      loadStats();
    };
    window.addEventListener("nas_server_url_changed", handleUrlChange);
    return () => { disposed = true; request.current?.abort(); window.removeEventListener("nas_server_url_changed", handleUrlChange); };
  }, []);

  const handleClearCache = async () => {
    if (!confirm("Clear local SSD chunk cache? (Files remain safely encrypted on Telegram)")) return;
    setClearingCache(true);
    try {
      await clearCache();
      setStatsRevision(value => value + 1);
      setCacheClearedSuccess(true);
      setTimeout(() => setCacheClearedSuccess(false), 3000);
      loadStats();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "Failed to clear cache");
    } finally {
      setClearingCache(false);
    }
  };

  const copyWebDavUrl = async () => {
    const url = getFinderMountUrl(stats);
    if (!url) return;
    try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { alert("Clipboard unavailable; copy the displayed URL manually."); }
  };

  const formatUptime = (seconds: number) => {
    const days = Math.floor(seconds / (3600 * 24));
    const hours = Math.floor((seconds % (3600 * 24)) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    if (days > 0) return `${days}d ${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h ${minutes}m ${secs}s`;
    if (minutes > 0) return `${minutes}m ${secs}s`;
    return `${secs}s`;
  };

  // Depends on window.location: derive it only after stats load so server and client markup match.
  const finderMountUrl = stats ? getFinderMountUrl(stats) : "";

  return (
    <div className="app-shell">
      <Sidebar
        storageRefreshTrigger={statsRevision}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
      />

      <div className="workspace">
        {/* Header */}
        <header className="system-header px-3 sm:px-6 flex items-center justify-between border-b border-white/5 backdrop-blur-md shrink-0 gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileSidebarOpen(true)}
              className="md:hidden p-1.5 -ml-1 rounded-lg text-neutral-400 hover:text-white hover:bg-white/5 transition-colors shrink-0"
              title="Open Menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h2 className="flex items-center gap-2 text-sm font-medium text-neutral-100 shrink-0">
              <Activity className="w-4 h-4 text-cyan-400" />
              <span>System</span>
            </h2>
          </div>

          <button
            onClick={loadStats}
            disabled={loading}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-neutral-300 hover:text-white bg-neutral-900/60 border border-white/5 hover:bg-neutral-800 transition-colors disabled:opacity-50"
            title="Refresh statistics"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>Refresh</span>
          </button>
        </header>

        {/* Content Body */}
        <main className="workspace-main px-4 sm:px-8 py-6">
          <div className="max-w-6xl mx-auto w-full space-y-4 sm:space-y-5">
            {(stats?.config.mock_storage || (stats?.config.legacy_oversized_chunks ?? 0) > 0 || (stats?.cache.protected_legacy_chunks ?? 0) > 0 || stats?.config.maintenance_error) && (
              <div role="alert" className="p-4 rounded-xl border border-amber-500/30 bg-amber-500/10 text-sm text-amber-200 space-y-1">
                {stats?.config.mock_storage && <p>Mock storage: files are stored locally, not in Telegram. Do not use this mode for production.</p>}
                {((stats?.config.legacy_oversized_chunks ?? 0) > 0 || (stats?.cache.protected_legacy_chunks ?? 0) > 0) && <p>Legacy oversized chunks detected. Preserve the cache and run the offline audit/rechunk tools before cleanup.</p>}
                {stats?.config.maintenance_error && <p>Background maintenance needs attention: {stats.config.maintenance_error}. Check the engine logs.</p>}
              </div>
            )}
            {/* Status Banner */}
          <div className="p-4 sm:p-6 rounded-2xl glass-card flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3 sm:gap-4">
              <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-2xl bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400 shadow-[0_0_20px_#a3efd022] shrink-0">
                <ShieldCheck className="w-5 h-5 sm:w-6 sm:h-6" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm sm:text-base font-semibold text-white">{loading ? "Checking vault…" : stats ? "Vault Engine" : "Unable to connect"}</h3>
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border whitespace-nowrap shrink-0 ${stats ? "bg-cyan-500/15 text-cyan-400 border-cyan-500/30" : "bg-rose-500/10 text-rose-300 border-rose-500/30"}`}>
                    {stats?.status.toUpperCase() || "OFFLINE"}
                  </span>
                </div>
                <p className="text-[11px] sm:text-xs text-neutral-400 mt-0.5">
                  Storage mode: {stats?.config.encryption_mode || "unknown"}. Encryption runs on your NAS backend.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 text-xs font-mono text-neutral-400 bg-neutral-900/60 px-3 py-1.5 sm:py-2 rounded-xl border border-white/5 self-stretch sm:self-auto justify-center">
              <Clock className="w-3.5 h-3.5 text-neutral-500" />
              <span>Uptime: {stats ? formatUptime(stats.uptime_seconds) : "—"}</span>
            </div>
          </div>

          {/* 4 Stats Cards */}
          <div className="stat-grid grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            {/* Total Storage Stored */}
            <div className="stat-card p-4 sm:p-5 rounded-2xl glass-card space-y-2.5 sm:space-y-3">
              <div className="flex items-center justify-between text-neutral-400">
                <span className="text-xs font-medium">Stored in Telegram</span>
                <HardDrive className="w-4 h-4 text-cyan-400" />
              </div>
              <div className="text-xl sm:text-2xl font-semibold tabular-nums tracking-tight text-white">
                {stats ? formatBytes(stats.storage.total_bytes) : "0 B"}
              </div>
              <p className="text-[11px] text-neutral-500">
                Across your Telegram channel
              </p>
            </div>

            {/* Total Chunks */}
            <div className="stat-card p-4 sm:p-5 rounded-2xl glass-card space-y-2.5 sm:space-y-3">
              <div className="flex items-center justify-between text-neutral-400">
                <span className="text-xs font-medium">Encrypted chunks</span>
                <Layers className="w-4 h-4 text-cyan-400" />
              </div>
              <div className="text-xl sm:text-2xl font-semibold tabular-nums tracking-tight text-white">
                {stats?.storage.total_chunks ?? 0}
              </div>
              <p className="text-[11px] text-neutral-500">
                {stats?.config.chunk_size_mb ?? 19} MB max per chunk
              </p>
            </div>

            {/* Total Files & Folders */}
            <div className="stat-card p-4 sm:p-5 rounded-2xl glass-card space-y-2.5 sm:space-y-3">
              <div className="flex items-center justify-between text-neutral-400">
                <span className="text-xs font-medium">Files</span>
                <FolderTree className="w-4 h-4 text-cyan-400" />
              </div>
              <div className="text-xl sm:text-2xl font-semibold tabular-nums tracking-tight text-white">
                {stats?.storage.total_files ?? 0}
              </div>
              <p className="text-[11px] text-neutral-500">
                In {stats?.storage.total_directories ?? 0} folders
              </p>
            </div>

            {/* Local Cache */}
            <div className="stat-card p-4 sm:p-5 rounded-2xl glass-card space-y-2.5 sm:space-y-3">
              <div className="flex items-center justify-between text-neutral-400">
                <span className="text-xs font-medium">Local cache</span>
                <Cpu className="w-4 h-4 text-cyan-400" />
              </div>
              <div className="text-xl sm:text-2xl font-semibold tabular-nums tracking-tight text-white">
                {stats ? formatBytes(stats.cache.cached_bytes) : "0 B"}
              </div>
              <p className="text-[11px] text-neutral-500">
                {stats?.cache.cached_chunks_count ?? 0} chunks in cache
              </p>
            </div>
          </div>

          {/* Detailed Cards: Cache Manager & macOS WebDAV Integration */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* Cache Management Card */}
            <div className="p-6 rounded-2xl glass-card space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-sm font-semibold text-white">Local cache</h4>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    Recently read chunks kept on this server’s disk for fast reopening
                  </p>
                </div>
                <button
                  onClick={handleClearCache}
                  disabled={clearingCache}
                  className="flex items-center gap-1.5 px-3 py-1.5 min-h-9 whitespace-nowrap shrink-0 rounded-xl text-xs font-medium text-neutral-300 bg-neutral-900/80 hover:bg-rose-500/15 hover:text-rose-300 border border-white/5 transition-all disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{clearingCache ? "Clearing…" : "Clear cache"}</span>
                </button>
              </div>

              {cacheClearedSuccess && (
                <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-400 flex items-center gap-2">
                  <Check className="w-4 h-4" />
                  <span>Local cache cleared successfully!</span>
                </div>
              )}

              <div className="p-4 rounded-xl bg-neutral-950/60 border border-white/5 space-y-2 text-xs">
                <div className="flex justify-between text-neutral-400">
                  <span>In use</span>
                  <span className="text-neutral-200 font-mono font-medium">
                    {stats ? formatBytes(stats.cache.cached_bytes) : "0 B"}
                  </span>
                </div>
                <div className="flex justify-between text-neutral-400">
                  <span>Limit</span>
                  <span className="text-neutral-200 font-mono font-medium">
                    {stats ? formatBytes(stats.cache.max_cache_bytes) : "5 GB"}
                  </span>
                </div>
                <div className="flex justify-between text-neutral-400">
                  <span>Chunks</span>
                  <span className="text-neutral-200 font-mono font-medium">
                    {stats?.cache.cached_chunks_count ?? 0}
                  </span>
                </div>
              </div>
            </div>

            {/* WebDAV & Finder Mount Card */}
            <div className="p-6 rounded-2xl glass-card space-y-4">
              <div>
                <h4 className="text-sm font-semibold text-white">Finder mount (WebDAV)</h4>
                <p className="text-xs text-neutral-400 mt-0.5">
                  In Finder, press ⌘K and paste this URL to mount the vault as a drive
                </p>
              </div>

              <div className="p-4 rounded-xl bg-neutral-950/60 border border-white/5 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-neutral-400 shrink-0">URL</span>
                  <div className="flex items-center gap-2 min-w-0">
                    <code className="text-xs font-mono text-cyan-400 truncate max-w-[200px] sm:max-w-md" title={finderMountUrl}>
                      {finderMountUrl || "—"}
                    </code>
                    <button
                      onClick={copyWebDavUrl}
                      disabled={!finderMountUrl}
                      aria-label="Copy Finder mount URL"
                      className="p-1 rounded bg-white/5 text-neutral-400 hover:text-white shrink-0 disabled:opacity-40"
                      title="Copy URL"
                    >
                      {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between text-xs text-neutral-400 pt-1 border-t border-white/5">
                  <span>Status</span>
                  <span className={`flex items-center gap-1.5 font-medium ${finderMountUrl ? "text-emerald-400" : "text-neutral-400"}`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${finderMountUrl ? "bg-emerald-400" : "bg-neutral-500"}`}></span>
                    {finderMountUrl ? "Enabled" : stats ? "Unavailable from here" : "Connecting…"}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Remote Server Connection Card */}
          <div className="p-4 sm:p-6 rounded-2xl glass-card space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
              <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1">
                <div className="w-10 h-10 rounded-xl bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400 shrink-0 mt-0.5 sm:mt-0">
                  <Server className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-sm font-semibold text-white leading-tight">Server connection</h4>
                    <button
                      type="button"
                      onClick={() => setIsConnectModalOpen(true)}
                      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border whitespace-nowrap shrink-0 transition-colors cursor-pointer hover:brightness-125 ${
                        customServerActive 
                          ? "bg-cyan-500/20 text-cyan-300 border-cyan-500/30" 
                          : "bg-emerald-500/20 text-emerald-400 border-emerald-500/30"
                      }`}
                      title="Click to configure server connection"
                    >
                      {customServerActive ? "REMOTE SERVER" : "LOCAL DEFAULT"}
                    </button>
                  </div>
                  <p className="text-[11px] sm:text-xs text-neutral-400 mt-1 sm:mt-0.5">
                    The Telegram-NAS engine this dashboard talks to
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setIsConnectModalOpen(true)}
                className="flex items-center justify-center gap-1.5 px-3.5 py-2 sm:py-1.5 rounded-xl text-xs font-medium text-neutral-200 hover:text-white bg-neutral-900/80 hover:bg-neutral-800 border border-white/10 transition-all shadow-sm w-full sm:w-auto shrink-0"
              >
                <Settings2 className="w-3.5 h-3.5 text-cyan-400" />
                <span>Change server</span>
              </button>
            </div>

            <div className="p-3.5 sm:p-4 rounded-xl bg-neutral-950/60 border border-white/5 grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4 text-xs">
              <div className="flex flex-col gap-1 min-w-0">
                <span className="text-neutral-400 text-[11px]">Endpoint</span>
                <code className="text-cyan-400 font-mono text-xs break-all">
                  {effectiveUrl || "http://127.0.0.1:8080"}
                </code>
              </div>
              <div className="flex flex-col gap-1 min-w-0">
                <span className="text-neutral-400 text-[11px]">Mode</span>
                <span className="text-neutral-200 font-medium">
                  {customServerActive ? "Custom Remote Server (In-Browser)" : "Same-Origin / Local Engine Proxy"}
                </span>
              </div>
            </div>
          </div>

          {/* Cryptography Guarantee Card */}
          <div className="p-4 sm:p-6 rounded-2xl glass-card flex items-start gap-3 sm:gap-4">
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400 shrink-0">
              <Lock className="w-4 h-4 sm:w-5 sm:h-5" />
            </div>
            <div>
              <h4 className="text-sm font-semibold text-white">Encryption and recovery</h4>
              <p className="text-xs text-neutral-400 mt-1 leading-relaxed">
                Your backend receives plaintext files and holds the vault key. With encryption enabled, Telegram receives opaque chunks with randomized names. Use HTTPS remotely and keep a verified recovery manifest. Bot attachments already exist on Telegram before NAS encryption.
              </p>
            </div>
          </div>
          </div>
        </main>
      </div>

      <ServerConnectModal 
        isOpen={isConnectModalOpen}
        onClose={() => setIsConnectModalOpen(false)}
        onConnected={loadStats}
      />
    </div>
  );
}
