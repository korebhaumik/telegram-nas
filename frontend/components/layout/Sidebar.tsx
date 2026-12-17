"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { 
  Folder, 
  Inbox, 
  Trash2, 
  Activity, 
  HardDrive, 
  Copy, 
  Check, 
  Layers,
  Server,
  Settings2,
  X
} from "lucide-react";
import { formatBytes } from "@/lib/utils";
import { fetchSystemStats, getEffectiveApiUrl, isCustomServerUrlSet, getFinderMountUrl, isLocalUrl } from "@/lib/api";
import { SystemStatsResponse } from "@/lib/types";
import ServerConnectModal from "@/components/modals/ServerConnectModal";
import LogoMark from "./LogoMark";

interface SidebarProps {
  currentPath?: string;
  onNavigate?: (path: string) => void;
  storageRefreshTrigger?: number;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

export default function Sidebar({ 
  currentPath = "/", 
  onNavigate, 
  storageRefreshTrigger = 0,
  mobileOpen = false,
  onCloseMobile
}: SidebarProps) {
  const pathname = usePathname();
  const [stats, setStats] = useState<SystemStatsResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [isConnectModalOpen, setIsConnectModalOpen] = useState(false);
  const [customServerActive, setCustomServerActive] = useState(false);
  const [effectiveUrl, setEffectiveUrl] = useState("");
  const request = useRef<AbortController | null>(null);

  const loadStats = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    fetchSystemStats(controller.signal)
      .then(data => { if (!controller.signal.aborted) setStats(data); })
      .catch((err) => {
        if (controller.signal.aborted) return;
        console.error("Failed to load stats in sidebar:", err);
        setStats(null);
      });
    setCustomServerActive(isCustomServerUrlSet());
    setEffectiveUrl(getEffectiveApiUrl());
  };

  useEffect(() => {
    let disposed = false;
    queueMicrotask(() => { if (!disposed) void loadStats(); });
    const handleUrlChange = () => {
      loadStats();
    };
    window.addEventListener("nas_server_url_changed", handleUrlChange);
    return () => { disposed = true; request.current?.abort(); window.removeEventListener("nas_server_url_changed", handleUrlChange); };
  }, [storageRefreshTrigger]);

  useEffect(() => {
    if (!mobileOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    const dismiss = (event: KeyboardEvent) => { if (event.key === "Escape") onCloseMobile?.(); };
    document.addEventListener("keydown", dismiss);
    return () => { document.removeEventListener("keydown", dismiss); previous?.focus(); };
  }, [mobileOpen, onCloseMobile]);

  const copyWebDavUrl = async () => {
    const url = getFinderMountUrl(stats);
    if (!url) return;
    try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { alert("Clipboard unavailable; copy the displayed URL manually."); }
  };

  const handleLinkClick = (path?: string) => {
    if (path && onNavigate) onNavigate(path);
    if (onCloseMobile) onCloseMobile();
  };

  const isAllFiles = pathname === "/" && currentPath !== "/Inbox";
  const isInbox = pathname === "/inbox" || (pathname === "/" && currentPath === "/Inbox");
  const isTrash = pathname === "/trash";
  const isSystem = pathname === "/system";

  const totalBytes = stats?.storage?.total_bytes || 0;
  const totalFiles = stats?.storage?.total_files || 0;
  const totalChunks = stats?.storage?.total_chunks || 0;
  const finderMountUrl = stats ? getFinderMountUrl(stats) : "";

  return (
    <>
      {/* Mobile Backdrop */}
      {mobileOpen && (
        <div 
          className="fixed inset-0 z-40 bg-black/75 backdrop-blur-sm md:hidden animate-in fade-in duration-200"
          onClick={onCloseMobile}
        />
      )}

      <aside aria-label="Main navigation" className={`vault-sidebar fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] md:relative md:w-64 flex flex-col justify-between p-4 glass-panel border-r border-white/5 select-none transition-transform duration-300 ease-in-out bg-[#0c0d14]/95 md:bg-transparent ${
        mobileOpen ? "translate-x-0 shadow-2xl" : "-translate-x-full invisible md:visible md:translate-x-0"
      }`}>
        {/* Brand Header */}
        <div>
          <div className="flex items-center justify-between px-2 py-3 mb-6">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-cyan-500/20 via-emerald-500/20 to-indigo-500/20 border border-cyan-500/30 flex items-center justify-center text-cyan-400 shadow-[0_0_20px_rgba(6,182,212,0.2)]">
                <LogoMark className="w-8 h-8" />
              </div>
              <div>
                <h1 className="font-semibold tracking-tight text-white flex items-center gap-1.5 text-base">
                  Telegram<span className="text-cyan-400">NAS</span>
                </h1>
                <div className="flex items-center gap-1.5 mt-0.5">
                  <span className={`w-1.5 h-1.5 rounded-full ${stats ? "bg-emerald-400" : "bg-neutral-500"}`}></span>
                  <span className="text-[10px] text-neutral-400 font-medium tracking-wide uppercase">
                    {stats ? `${stats.config.encryption_mode} · ${stats.status}` : "Disconnected"}
                  </span>
                </div>
              </div>
            </div>

            {/* Mobile Close Button */}
            <button
              onClick={onCloseMobile}
              className="md:hidden p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-white/5 transition-colors"
              title="Close Menu"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <p className="sidebar-caption">WORKSPACE</p>
          {/* Navigation Items */}
          <nav className="space-y-1">
            <Link
              href="/"
              onClick={() => handleLinkClick("/")}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all ${
                isAllFiles 
                  ? "bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 shadow-[0_0_15px_rgba(6,182,212,0.1)]" 
                  : "text-neutral-400 hover:text-neutral-200 hover:bg-white/[0.03]"
              }`}
            >
              <Folder className={`w-4 h-4 ${isAllFiles ? "text-cyan-400" : "text-neutral-400"}`} />
              <span>All Files</span>
            </Link>

            <Link
              href="/inbox"
              onClick={() => handleLinkClick("/Inbox")}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all ${
                isInbox 
                  ? "bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 shadow-[0_0_15px_rgba(6,182,212,0.1)]" 
                  : "text-neutral-400 hover:text-neutral-200 hover:bg-white/[0.03]"
              }`}
            >
              <Inbox className={`w-4 h-4 ${isInbox ? "text-cyan-400" : "text-neutral-400"}`} />
              <span>Inbox</span>
            </Link>

            <Link
              href="/trash"
              onClick={() => handleLinkClick()}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all ${
                isTrash 
                  ? "bg-rose-500/10 text-rose-400 border border-rose-500/20 shadow-[0_0_15px_rgba(244,63,94,0.1)]" 
                  : "text-neutral-400 hover:text-neutral-200 hover:bg-white/[0.03]"
              }`}
            >
              <Trash2 className={`w-4 h-4 ${isTrash ? "text-rose-400" : "text-neutral-400"}`} />
              <span>Trash Bin</span>
            </Link>

            <Link
              href="/system"
              onClick={() => handleLinkClick()}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all ${
                isSystem 
                  ? "bg-indigo-500/10 text-indigo-400 border border-indigo-500/20 shadow-[0_0_15px_rgba(99,102,241,0.1)]" 
                  : "text-neutral-400 hover:text-neutral-200 hover:bg-white/[0.03]"
              }`}
            >
              <Activity className={`w-4 h-4 ${isSystem ? "text-indigo-400" : "text-neutral-400"}`} />
              <span>System Telemetry</span>
            </Link>
          </nav>
        </div>

      {/* Sidebar Footer */}
      <div className="space-y-3 pt-4 border-t border-white/5">
        {/* Storage Card */}
        <div className="p-3.5 rounded-xl bg-neutral-900/40 border border-white/5 space-y-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-neutral-400 font-medium flex items-center gap-1.5">
              <HardDrive className="w-3.5 h-3.5 text-cyan-400" />
              Telegram Storage
            </span>
            <span className="text-neutral-200 font-semibold font-mono">
              {formatBytes(totalBytes)}
            </span>
          </div>

          <p className="text-[10px] text-neutral-500">Stored across your Telegram vault</p>

          <div className="flex items-center justify-between text-[11px] text-neutral-400 pt-0.5">
            <span>{totalFiles} files</span>
            <span className="flex items-center gap-1">
              <Layers className="w-3 h-3 text-neutral-500" />
              {totalChunks} chunks
            </span>
          </div>
        </div>

        {/* Server Connection Status & Config */}
        <button type="button" aria-label="Configure server connection"
          onClick={() => { onCloseMobile?.(); setIsConnectModalOpen(true); }}
          className="group cursor-pointer p-2.5 rounded-xl bg-neutral-900/40 hover:bg-neutral-800/60 border border-white/5 transition-all flex items-center justify-between text-xs"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-1.5 rounded-lg bg-cyan-500/10 text-cyan-400 shrink-0">
              <Server className="w-3.5 h-3.5" />
            </div>
            <div className="flex flex-col min-w-0">
              <span className="text-[10px] text-neutral-400 uppercase tracking-wider font-semibold flex items-center gap-1.5">
                <span className={`w-1.5 h-1.5 rounded-full ${customServerActive ? "bg-cyan-400 animate-pulse" : "bg-emerald-400"}`} />
                {customServerActive ? "Remote Server" : "Server Connection"}
              </span>
              <span className="text-[11px] text-neutral-300 font-mono truncate max-w-[130px] group-hover:text-white transition-colors">
                {customServerActive 
                  ? effectiveUrl.replace(/^https?:\/\//, "") 
                  : `Default (${isLocalUrl(effectiveUrl) ? "Local" : "Cloud"})`}
              </span>
            </div>
          </div>
          <span className="p-1 rounded-md bg-white/5 text-neutral-400 group-hover:text-white group-hover:bg-white/10 transition-colors"><Settings2 className="w-3.5 h-3.5" /></span>
        </button>

        {/* Finder WebDAV Quick Connect */}
        <button type="button" aria-label="Copy Finder mount URL" disabled={!finderMountUrl}
          onClick={copyWebDavUrl}
          className="group cursor-pointer p-2.5 rounded-xl bg-neutral-900/20 hover:bg-neutral-800/40 border border-white/5 transition-all flex items-center justify-between text-xs"
        >
          <div className="flex flex-col min-w-0 pr-2">
            <span className="text-[10px] text-neutral-500 uppercase tracking-wider font-semibold">macOS Finder Mount</span>
            <code className="text-[11px] text-neutral-300 font-mono group-hover:text-cyan-400 transition-colors truncate" title={finderMountUrl}>
              {finderMountUrl || (stats ? "WebDAV is off" : "Connecting…")}
            </code>
          </div>
          <span className="p-1.5 rounded-md bg-white/5 text-neutral-400 group-hover:text-white transition-colors shrink-0">
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          </span>
        </button>
      </div>
    </aside>

    <nav className="mobile-dock" aria-label="Mobile navigation">
      {[{ href: "/", label: "Vault", icon: Folder, active: isAllFiles }, { href: "/inbox", label: "Inbox", icon: Inbox, active: isInbox }, { href: "/trash", label: "Trash", icon: Trash2, active: isTrash }, { href: "/system", label: "System", icon: Activity, active: isSystem }].map(({ href, label, icon: Icon, active }) => (
        <Link key={href} href={href} aria-current={active ? "page" : undefined} onClick={() => handleLinkClick(href === "/" ? "/" : href === "/inbox" ? "/Inbox" : undefined)}><Icon size={21} strokeWidth={1.7} /><span>{label}</span></Link>
      ))}
    </nav>
    <ServerConnectModal 
      isOpen={isConnectModalOpen}
      onClose={() => setIsConnectModalOpen(false)}
      onConnected={loadStats}
    />
  </>
);
}
