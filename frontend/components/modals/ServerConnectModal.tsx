"use client";

import React, { useState, useEffect } from "react";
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
  Globe
} from "lucide-react";
import { 
  getCustomServerUrl, 
  setCustomServerUrl, 
  clearCustomServerUrl, 
  testServerConnection,
  ConnectionTestResult,
  getEffectiveApiUrl
} from "@/lib/api";

interface ServerConnectModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConnected?: () => void;
}

export default function ServerConnectModal({ isOpen, onClose, onConnected }: ServerConnectModalProps) {
  const [url, setUrl] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [savedSuccess, setSavedSuccess] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setUrl(getCustomServerUrl());
      setTestResult(null);
      setSavedSuccess(false);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await testServerConnection(url.trim() || undefined);
      setTestResult(result);
    } finally {
      setTesting(false);
    }
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = url.trim();
    if (clean) {
      setCustomServerUrl(clean);
    } else {
      clearCustomServerUrl();
    }
    setSavedSuccess(true);
    setTimeout(() => {
      setSavedSuccess(false);
      onConnected?.();
      onClose();
    }, 600);
  };

  const handleResetDefault = () => {
    clearCustomServerUrl();
    setUrl("");
    setTestResult(null);
    setSavedSuccess(true);
    setTimeout(() => {
      setSavedSuccess(false);
      onConnected?.();
      onClose();
    }, 600);
  };

  const effectiveUrl = getEffectiveApiUrl();
  const isCustomActive = Boolean(getCustomServerUrl().trim());

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-in fade-in duration-200">
      <div className="fixed inset-0" onClick={onClose} />
      
      <div className="relative w-full max-w-lg rounded-2xl glass-panel border border-white/10 p-6 shadow-2xl z-10 animate-in zoom-in-95 duration-200 space-y-5">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-white/5 pb-4">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400">
              <Server className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-white">Remote Server Connection</h3>
              <p className="text-[11px] text-neutral-400">
                Configure your remote or self-hosted Telegram-NAS backend
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-neutral-400 hover:text-white p-1 rounded-lg transition-colors hover:bg-white/5"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Current Active Server Info */}
        <div className="p-3.5 rounded-xl bg-neutral-900/60 border border-white/5 flex items-center justify-between text-xs">
          <div className="flex items-center gap-2.5">
            <span className={`w-2 h-2 rounded-full ${isCustomActive ? "bg-cyan-400 animate-pulse" : "bg-emerald-400"}`} />
            <div className="flex flex-col">
              <span className="text-[10px] text-neutral-400 font-medium uppercase tracking-wider">
                {isCustomActive ? "Custom Remote Server" : "Default Server"}
              </span>
              <span className="font-mono text-neutral-200 truncate max-w-[260px]">
                {effectiveUrl}
              </span>
            </div>
          </div>
          {isCustomActive && (
            <button
              type="button"
              onClick={handleResetDefault}
              className="flex items-center gap-1 text-[11px] text-neutral-400 hover:text-rose-300 transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset Default</span>
            </button>
          )}
        </div>

        {/* Input Form */}
        <form onSubmit={handleSave} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-neutral-300 mb-1.5 flex items-center justify-between">
              <span>Server Address (HTTP / HTTPS)</span>
              <span className="text-[10px] text-neutral-500">Leave blank for default (local)</span>
            </label>
            <div className="relative flex items-center">
              <Globe className="w-4 h-4 text-neutral-500 absolute left-3 pointer-events-none" />
              <input
                type="text"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  setTestResult(null);
                }}
                placeholder="e.g. https://nas.example.com or http://192.168.1.50:8080"
                className="w-full pl-9 pr-24 py-2 text-xs rounded-xl bg-neutral-900/90 border border-white/10 text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-cyan-500/50 focus:ring-1 focus:ring-cyan-500/50 font-mono"
              />
              <button
                type="button"
                onClick={handleTest}
                disabled={testing}
                className="absolute right-1.5 px-3 py-1 text-[11px] font-medium rounded-lg bg-white/10 hover:bg-white/15 text-neutral-200 transition-all flex items-center gap-1.5 disabled:opacity-50"
              >
                {testing ? (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin text-cyan-400" />
                    <span>Pinging...</span>
                  </>
                ) : (
                  <>
                    <Wifi className="w-3 h-3 text-cyan-400" />
                    <span>Test</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Test Connection Results */}
          {testResult && (
            <div
              className={`p-3 rounded-xl border text-xs flex items-start gap-2.5 animate-in fade-in duration-150 ${
                testResult.ok
                  ? "bg-emerald-500/10 border-emerald-500/20 text-emerald-300"
                  : "bg-rose-500/10 border-rose-500/20 text-rose-300"
              }`}
            >
              {testResult.ok ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              )}
              <div className="flex-1">
                <div className="flex items-center justify-between font-medium">
                  <span>{testResult.statusText}</span>
                  {testResult.latencyMs !== undefined && (
                    <span className="font-mono text-[11px] opacity-80">{testResult.latencyMs} ms</span>
                  )}
                </div>
                {testResult.error && (
                  <p className="text-[11px] text-rose-400/90 mt-1 leading-relaxed">
                    {testResult.error}
                  </p>
                )}
                {testResult.ok && testResult.stats && (
                  <p className="text-[11px] text-emerald-400/80 mt-1">
                    Telegram-NAS (Status: {testResult.stats.status}) • {testResult.stats.storage.total_files} files stored
                  </p>
                )}
              </div>
            </div>
          )}

          {/* CORS & Remote Server Notice */}
          <div className="p-3 rounded-xl bg-neutral-950/50 border border-white/5 flex items-start gap-2.5 text-[11px] text-neutral-400 leading-relaxed">
            <ShieldAlert className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
            <div>
              <span className="text-neutral-300 font-medium">Remote Server CORS Tip: </span>
              Ensure your backend&apos;s <code className="text-cyan-300 font-mono">.env</code> on the remote server permits this frontend origin in <code className="text-cyan-300 font-mono">CORS_ORIGINS</code> (e.g. <code className="text-neutral-300 font-mono">{`["http://localhost:3000", "https://yourdomain.com"]`}</code>).
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex items-center justify-between pt-2 border-t border-white/5">
            <button
              type="button"
              onClick={handleResetDefault}
              className="text-xs text-neutral-400 hover:text-white transition-colors"
            >
              Use Default (Local)
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-neutral-400 hover:text-neutral-200 hover:bg-white/5 transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savedSuccess}
                className="flex items-center gap-1.5 px-4 py-1.5 rounded-xl text-xs font-medium text-black bg-gradient-to-r from-cyan-400 to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 disabled:opacity-50 transition-all shadow-[0_0_15px_rgba(6,182,212,0.3)] font-medium"
              >
                {savedSuccess ? (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Saved!</span>
                  </>
                ) : (
                  <>
                    <span>Save & Connect</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
