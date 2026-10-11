"use client";

import React, { useState, useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useDialog } from "@/hooks/useDialog";
import { 
  Server, 
  X, 
  CheckCircle2, 
  AlertCircle, 
  Loader2, 
  RotateCcw, 
  Wifi, 
  ShieldAlert,
  ArrowRight,
  Globe,
  HardDrive,
  Layers,
  Sparkles
} from "lucide-react";
import { 
  getCustomServerUrl, 
  setCustomServerUrl, 
  testServerConnection,
  ConnectionTestResult,
  getEffectiveApiUrl,
  getDefaultApiUrl,
  isLocalUrl
} from "@/lib/api";
import { formatBytes } from "@/lib/utils";

interface ServerConnectModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConnected?: () => void;
}

const subscribe = () => () => {};
export default function ServerConnectModal(props: ServerConnectModalProps) {
  const mounted = useSyncExternalStore(subscribe, () => true, () => false);
  return props.isOpen && mounted ? <ServerConnectForm {...props} /> : null;
}

function ServerConnectForm({ onClose, onConnected }: ServerConnectModalProps) {
  const [url, setUrl] = useState(getCustomServerUrl);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const testId = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  useDialog(panel, onClose);

  useEffect(() => () => { testId.current += 1; }, []);

  const handleTest = async () => {
    const id = ++testId.current;
    setTesting(true);
    setTestResult(null);
    const result = await testServerConnection(url.trim(), username, password);
    if (id === testId.current) { setTestResult(result); setTesting(false); }
  };

  const connect = async (target: string) => {
    const id = ++testId.current;
    setTesting(true);
    const result = await testServerConnection(target, username, password);
    if (id !== testId.current) return;
    setTesting(false);
    setTestResult(result);
    if (!result.ok) return;
    setCustomServerUrl(target);
    setSavedSuccess(true);
    setPassword("");
    onConnected?.();
    onClose();
  };
  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    void connect(url.trim());
  };

  const handleResetDefault = () => { void connect(""); };

  const setPreset = (presetUrl: string) => {
    testId.current += 1;
    setTesting(false);
    setUrl(presetUrl);
    setTestResult(null);
  };

  const effectiveUrl = getEffectiveApiUrl();
  const defaultUrl = getDefaultApiUrl();
  const isCustomActive = Boolean(getCustomServerUrl().trim());
  const isEffectiveLocal = isLocalUrl(effectiveUrl);
  const isDefaultLocal = isLocalUrl(defaultUrl);

  const modalContent = (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-6 bg-black/80 backdrop-blur-md animate-in fade-in duration-200">
      <div className="fixed inset-0" onClick={onClose} />
      
      <div ref={panel} role="dialog" aria-modal="true" aria-label="Server connection" className="modal-panel relative w-full max-w-xl md:max-w-2xl max-h-[92dvh] flex flex-col rounded-2xl glass-panel border border-white/10 p-5 sm:p-7 shadow-2xl z-10 animate-in zoom-in-95 duration-200">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-white/5 pb-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0 pr-2">
            <div className="w-10 h-10 rounded-xl bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400 shrink-0 shadow-[0_0_15px_rgba(6,182,212,0.15)]">
              <Server className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-white truncate">Remote Server Connection</h3>
              <p className="text-xs text-neutral-400 truncate mt-0.5">
                Connect your WebNAS dashboard to any remote or self-hosted Telegram-NAS engine
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-neutral-400 hover:text-white p-1.5 rounded-lg transition-colors hover:bg-white/5 shrink-0"
            title="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Form Body */}
        <form onSubmit={handleSave} className="flex-1 overflow-y-auto space-y-5 pr-1 scrollbar-thin mt-4">
          {/* Current Active Server Info Card */}
          <div className="p-3.5 sm:p-4 rounded-xl bg-neutral-900/60 border border-white/5 flex flex-col sm:flex-row sm:items-center justify-between text-xs gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${isCustomActive ? "bg-cyan-400 animate-pulse" : "bg-emerald-400"}`} />
              <div className="flex flex-col min-w-0">
                <span className="text-[10px] text-neutral-400 font-semibold uppercase tracking-wider">
                  {isCustomActive 
                    ? (isEffectiveLocal ? "Active: Custom Server (Local)" : "Active: Custom Remote Server") 
                    : `Active: Default Engine (${isEffectiveLocal ? "Local" : "Cloud"})`}
                </span>
                <span className="font-mono text-neutral-200 truncate max-w-[240px] sm:max-w-md text-xs sm:text-[13px] mt-0.5" title={effectiveUrl}>
                  {effectiveUrl}
                </span>
              </div>
            </div>
            {isCustomActive && (
              <button
                type="button"
                onClick={handleResetDefault}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/20 transition-colors text-xs self-start sm:self-auto shrink-0 font-medium"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset to Default</span>
              </button>
            )}
          </div>

          {/* Input & Test Controls */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <label className="font-medium text-neutral-200">
                Server Endpoint URL (HTTP / HTTPS)
              </label>
              <span className="text-[11px] text-neutral-500">Leave blank to use default</span>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1 flex items-center min-w-0">
                <Globe className="w-4 h-4 text-neutral-500 absolute left-3.5 pointer-events-none shrink-0" />
                <input
                  type="text"
                  value={url}
                  onChange={(e) => {
                    testId.current += 1;
                    setTesting(false);
                    setUrl(e.target.value);
                    setTestResult(null);
                  }}
                  placeholder="e.g. https://nas.example.com or http://192.168.1.50:8080"
                  className="w-full pl-10 pr-3.5 py-2.5 text-xs sm:text-sm rounded-xl bg-neutral-900/90 border border-white/10 text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-cyan-500/50 focus:ring-1 focus:ring-cyan-500/50 font-mono"
                />
              </div>
              <button
                type="button"
                onClick={handleTest}
                disabled={testing}
                className="h-10 sm:h-auto px-4 py-2 text-xs font-medium rounded-xl bg-white/10 hover:bg-white/15 text-neutral-200 transition-all flex items-center justify-center gap-2 disabled:opacity-50 shrink-0 border border-white/5"
              >
                {testing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin text-cyan-400" />
                    <span>Pinging...</span>
                  </>
                ) : (
                  <>
                    <Wifi className="w-4 h-4 text-cyan-400" />
                    <span>Test Ping</span>
                  </>
                )}
              </button>
            </div>

            {/* Quick Presets */}
            <div className="flex items-center gap-2 pt-1 flex-wrap text-[11px]">
              <span className="text-neutral-500 flex items-center gap-1 shrink-0">
                <Sparkles className="w-3 h-3 text-cyan-400" /> Presets:
              </span>
              <button
                type="button"
                onClick={() => setPreset("http://127.0.0.1:8080")}
                className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-300 font-mono transition-colors"
              >
                http://127.0.0.1:8080
              </button>
              <button
                type="button"
                onClick={() => setPreset("http://localhost:8080")}
                className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-300 font-mono transition-colors"
              >
                http://localhost:8080
              </button>
              <button
                type="button"
                onClick={() => setPreset("")}
                className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-300 transition-colors"
              >
                Same-Origin (/api)
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <label>Web username<input autoComplete="username" value={username} onChange={e => { setUsername(e.target.value); testId.current += 1; setTesting(false); }} className="w-full p-2 mt-1 rounded bg-neutral-900" /></label>
            <label>Web password<input type="password" autoComplete="current-password" value={password} onChange={e => { setPassword(e.target.value); testId.current += 1; setTesting(false); }} className="w-full p-2 mt-1 rounded bg-neutral-900" /></label>
            <p className="col-span-2 text-neutral-400">Credentials are exchanged for a session token kept only in this tab. Remote connections require HTTPS.</p>
          </div>

          {/* Test Connection Results Card */}
          {testResult && (
            <div
              className={`p-4 rounded-xl border text-xs space-y-3 animate-in fade-in duration-200 ${
                testResult.ok
                  ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-300"
                  : "bg-rose-500/10 border-rose-500/20 text-rose-300"
              }`}
            >
              <div className="flex items-center justify-between font-semibold text-sm">
                <div className="flex items-center gap-2">
                  {testResult.ok ? (
                    <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                  ) : (
                    <AlertCircle className="w-5 h-5 text-rose-400 shrink-0" />
                  )}
                  <span>{testResult.statusText}</span>
                </div>
                {testResult.latencyMs !== undefined && (
                  <span className="font-mono text-xs px-2 py-0.5 rounded bg-black/30 border border-white/5">
                    {testResult.latencyMs} ms
                  </span>
                )}
              </div>

              {testResult.error && (
                <p className="text-xs text-rose-300/90 leading-relaxed break-words bg-black/30 p-2.5 rounded-lg">
                  {testResult.error}
                </p>
              )}

              {testResult.ok && testResult.stats && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-2 border-t border-emerald-500/20 text-neutral-200">
                  <div className="p-2 rounded-lg bg-black/30 border border-white/5 flex flex-col">
                    <span className="text-[10px] text-neutral-400 font-medium">STATUS</span>
                    <span className="text-xs font-semibold text-emerald-400 uppercase mt-0.5">
                      {testResult.stats.status}
                    </span>
                  </div>
                  <div className="p-2 rounded-lg bg-black/30 border border-white/5 flex flex-col">
                    <span className="text-[10px] text-neutral-400 font-medium flex items-center gap-1">
                      <HardDrive className="w-3 h-3 text-cyan-400" /> STORAGE
                    </span>
                    <span className="text-xs font-semibold font-mono mt-0.5">
                      {formatBytes(testResult.stats.storage.total_bytes)}
                    </span>
                  </div>
                  <div className="p-2 rounded-lg bg-black/30 border border-white/5 flex flex-col">
                    <span className="text-[10px] text-neutral-400 font-medium flex items-center gap-1">
                      <Layers className="w-3 h-3 text-emerald-400" /> FILES & CHUNKS
                    </span>
                    <span className="text-xs font-semibold font-mono mt-0.5">
                      {testResult.stats.storage.total_files} files ({testResult.stats.storage.total_chunks} chunks)
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* CORS & Remote Server Notice */}
          <div className="p-3.5 rounded-xl bg-neutral-950/50 border border-white/5 flex items-start gap-3 text-xs text-neutral-400 leading-relaxed">
            <ShieldAlert className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
            <div className="break-words min-w-0">
              <span className="text-neutral-200 font-medium">Remote Server CORS Configuration: </span>
              Ensure your remote server&apos;s <code className="text-cyan-300 font-mono">.env</code> permits this frontend domain in <code className="text-cyan-300 font-mono">CORS_ORIGINS</code> (e.g. <code className="text-neutral-300 font-mono">{`["http://localhost:3000", "https://yourdomain.com"]`}</code>).
            </div>
          </div>

          {/* Action Buttons Footer */}
          <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-3 pt-4 border-t border-white/5 shrink-0">
            <button
              type="button"
              onClick={handleResetDefault}
              className="text-xs text-neutral-400 hover:text-white transition-colors text-center sm:text-left py-1 sm:py-0"
            >
              Use Default ({isDefaultLocal ? "Local" : "Cloud"})
            </button>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 sm:flex-none px-4 py-2 rounded-xl text-xs font-medium text-neutral-400 hover:text-neutral-200 hover:bg-white/5 transition-colors text-center"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savedSuccess || testing}
                className="flex-1 sm:flex-none flex items-center justify-center gap-2 px-5 py-2 rounded-xl text-xs font-medium text-black bg-gradient-to-r from-cyan-400 to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 disabled:opacity-50 transition-all shadow-[0_0_15px_rgba(6,182,212,0.3)] font-semibold"
              >
                {savedSuccess ? (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Connected!</span>
                  </>
                ) : (
                  <>
                    <span>Save & Connect</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
