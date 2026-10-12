"use client";

import React, { useState, useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useDialog } from "@/hooks/useDialog";
import { Server, X, CheckCircle2, AlertCircle, Loader2, Wifi, ShieldCheck, ArrowRight, Globe, Monitor, Eye, EyeOff, ChevronDown } from "lucide-react";
import { getCustomServerUrl, setCustomServerUrl, testServerConnection, ConnectionTestResult, getEffectiveApiUrl, getDefaultApiUrl, isLocalUrl, normalizeServerUrl } from "@/lib/api";
import { formatBytes } from "@/lib/utils";

interface ServerConnectModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConnected?: () => void;
}

const subscribe = () => () => {};
const inputClass = "w-full rounded-xl border border-white/10 bg-black/20 px-3.5 py-3 text-sm text-neutral-100 placeholder:text-neutral-500 focus:outline-none focus:border-[var(--mint)] disabled:opacity-50";

export default function ServerConnectModal(props: ServerConnectModalProps) {
  const mounted = useSyncExternalStore(subscribe, () => true, () => false);
  return props.isOpen && mounted ? <ServerConnectForm {...props} /> : null;
}

function ServerConnectForm({ onClose, onConnected }: ServerConnectModalProps) {
  const [url, setUrl] = useState(getCustomServerUrl);
  const [mode, setMode] = useState<"default" | "custom">(() => getCustomServerUrl() ? "custom" : "default");
  const [busy, setBusy] = useState<"test" | "connect" | null>(null);
  const [result, setResult] = useState<ConnectionTestResult | null>(null);
  const [authEnabled, setAuthEnabled] = useState(false);
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const requestId = useRef(0);
  const pending = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  useDialog(panel, onClose);
  useEffect(() => () => { requestId.current += 1; }, []);

  const target = mode === "default" ? "" : url.trim();
  let urlError = "";
  if (mode === "custom") {
    if (!target) urlError = "Enter your engine’s address to continue.";
    else {
      try { normalizeServerUrl(target); }
      catch { urlError = "Use an HTTP(S) address without credentials, a query, or a fragment."; }
    }
  }
  const credentialError = authEnabled && (!username.trim() || !password) ? "Enter both your web username and password." : "";
  const selectedUrl = target || getDefaultApiUrl();
  const insecureRemote = !urlError && selectedUrl.startsWith("http:") && !isLocalUrl(selectedUrl);
  const clearResult = () => setResult(null);

  const run = async (action: "test" | "connect") => {
    if (pending.current || urlError || credentialError) return;
    pending.current = true;
    const id = ++requestId.current;
    setBusy(action);
    setResult(null);
    const response = await testServerConnection(target, authEnabled ? username : undefined, authEnabled ? password : undefined);
    if (id !== requestId.current) return;
    pending.current = false;
    setBusy(null);
    setResult(response);
    if (response.error === "Login required") setAuthEnabled(true);
    if (response.ok && action === "connect") {
      setCustomServerUrl(target);
      setPassword("");
      onConnected?.();
      onClose();
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 sm:p-6">
      <div className="absolute inset-0" onClick={onClose} aria-hidden="true" />
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby="server-connect-title" aria-describedby="server-connect-description" className="modal-panel glass-panel relative z-10 flex w-full max-w-lg max-h-[92dvh] flex-col overflow-hidden rounded-3xl shadow-2xl">
        <header className="flex items-start gap-3 border-b border-white/5 px-5 py-5 sm:px-6">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[var(--mint)]/10 text-[var(--mint)]"><Server size={21} /></div>
          <div className="min-w-0 flex-1">
            <h2 id="server-connect-title" className="text-lg font-semibold tracking-tight">Server connection</h2>
            <p id="server-connect-description" className="mt-1 text-xs leading-relaxed text-neutral-400">Choose the engine that stores and serves your files.</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close server connection" className="flex w-11 shrink-0 items-center justify-center rounded-xl text-neutral-400 hover:bg-white/5 hover:text-white"><X size={20} /></button>
        </header>

        <form onSubmit={e => { e.preventDefault(); void run("connect"); }} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6 space-y-5">
            <div className="rounded-xl border border-white/5 bg-black/15 px-3.5 py-3">
              <p className="text-[10px] font-semibold uppercase tracking-widest text-neutral-500">Currently selected</p>
              <p className="mt-1 break-all font-mono text-xs text-neutral-300">{getEffectiveApiUrl()}</p>
            </div>

            <fieldset disabled={Boolean(busy)} className="space-y-4 disabled:opacity-60">
              <legend className="mb-2 text-sm font-medium">Connect to</legend>
              <div className="grid grid-cols-2 gap-2">
                {(["default", "custom"] as const).map(option => (
                  <button key={option} type="button" aria-pressed={mode === option} onClick={() => { setMode(option); clearResult(); }} className={`flex items-center gap-2 rounded-xl border px-3 py-3 text-sm transition-colors ${mode === option ? "border-[var(--mint)]/50 bg-[var(--mint)]/10 text-[var(--mint)]" : "border-white/10 text-neutral-400 hover:bg-white/5"}`}>
                    {option === "default" ? <Monitor size={17} /> : <Globe size={17} />}
                    {option === "default" ? "Default engine" : "Custom server"}
                  </button>
                ))}
              </div>

              {mode === "default" ? (
                <div className="text-xs leading-relaxed text-neutral-400">
                  <p>Use the engine configured for this dashboard.</p>
                  <p className="mt-1 break-all font-mono text-neutral-300">{getDefaultApiUrl()}</p>
                </div>
              ) : (
                <div>
                  <label htmlFor="server-endpoint" className="mb-2 block text-xs font-medium text-neutral-300">Engine URL</label>
                  <input id="server-endpoint" type="text" inputMode="url" autoComplete="url" autoCapitalize="none" spellCheck={false} value={url} onChange={e => { setUrl(e.target.value); clearResult(); }} placeholder="https://nas.example.com" aria-invalid={Boolean(urlError)} aria-describedby="server-url-help" className={`${inputClass} font-mono`} />
                  <p id="server-url-help" className={`mt-2 text-xs leading-relaxed ${urlError && target ? "text-rose-300" : "text-neutral-500"}`}>{urlError && target ? urlError : "Enter the engine address, not the /api or /webdav endpoint."}</p>
                  <button type="button" onClick={() => { setUrl("http://127.0.0.1:8080"); clearResult(); }} className="mt-1 text-xs text-[var(--mint)] hover:underline">Use local engine · 127.0.0.1:8080</button>
                </div>
              )}

              <div className="rounded-xl border border-white/10 p-3.5">
                <label className="flex cursor-pointer items-center gap-3">
                  <ShieldCheck size={18} className="shrink-0 text-neutral-400" />
                  <span className="flex-1 text-sm">Sign in to this engine<span className="mt-0.5 block text-xs text-neutral-500">Only needed when web authentication is enabled.</span></span>
                  <input type="checkbox" checked={authEnabled} onChange={e => { setAuthEnabled(e.target.checked); setPassword(""); setShowPassword(false); clearResult(); }} aria-controls="server-credentials" className="h-4 min-h-4! w-4 shrink-0 accent-[var(--mint)]" />
                </label>
                {authEnabled && (
                  <div id="server-credentials" className="mt-4 space-y-3 border-t border-white/5 pt-4">
                    <div><label htmlFor="server-username" className="mb-1.5 block text-xs text-neutral-300">Web username</label><input id="server-username" autoComplete="username" value={username} onChange={e => { setUsername(e.target.value); clearResult(); }} className={inputClass} /></div>
                    <div>
                      <label htmlFor="server-password" className="mb-1.5 block text-xs text-neutral-300">Web password</label>
                      <div className="relative"><input id="server-password" type={showPassword ? "text" : "password"} autoComplete="current-password" value={password} onChange={e => { setPassword(e.target.value); clearResult(); }} className={`${inputClass} pr-12`} /><button type="button" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)} className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-neutral-400 hover:text-white">{showPassword ? <EyeOff size={17} /> : <Eye size={17} />}</button></div>
                    </div>
                    <p className="text-xs leading-relaxed text-neutral-500">Your session stays in this tab. Remote sign-in requires HTTPS.</p>
                  </div>
                )}
              </div>
            </fieldset>

            {insecureRemote && <p className="flex items-start gap-2 rounded-xl border border-amber-400/20 bg-amber-400/5 p-3 text-xs leading-relaxed text-amber-200"><AlertCircle size={16} className="shrink-0 mt-0.5" />This remote address uses HTTP. Use HTTPS and enable web authentication before exposing your files remotely.</p>}

            <div aria-live="polite" aria-atomic="true">
              {busy && <p role="status" className="flex items-center gap-2 text-sm text-[var(--mint)]"><Loader2 size={17} className="animate-spin" />{busy === "test" ? "Checking engine connection…" : "Verifying and connecting…"}</p>}
              {result && <div className={`rounded-xl border p-3.5 text-sm ${result.ok ? "border-[var(--mint)]/25 bg-[var(--mint)]/5" : "border-rose-400/25 bg-rose-400/5"}`}>
                <div className="flex items-center gap-2"><span className={result.ok ? "text-[var(--mint)]" : "text-rose-300"}>{result.ok ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}</span><p className="flex-1 font-medium">{result.statusText}</p>{result.latencyMs !== undefined && <span className="text-xs font-mono text-neutral-400">{result.latencyMs} ms</span>}</div>
                {result.error && <p className="mt-2 break-words text-xs leading-relaxed text-rose-200">{result.error === "Login required" ? "This engine requires a login. Enter your web credentials above, then try again." : result.error}</p>}
                {result.ok && result.stats && <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-white/5 pt-3 text-xs text-neutral-400"><span>{formatBytes(result.stats.storage.total_bytes)} stored</span><span>{result.stats.storage.total_files} files</span><span>Storage: {result.stats.status}</span></div>}
                {result.ok && <p className="mt-2 text-xs text-neutral-400">Ready to connect. Your current server hasn’t changed yet.</p>}
              </div>}
            </div>

            <details className="group text-xs text-neutral-400">
              <summary className="flex items-center justify-between gap-2 rounded-lg font-medium hover:text-neutral-200">Trouble connecting?<ChevronDown size={15} className="transition-transform group-open:rotate-180" /></summary>
              <div className="mt-2 space-y-2 rounded-xl bg-black/15 p-3.5 leading-relaxed">
                <p>Check that the engine is running and the address is reachable from this browser. HTTPS dashboards cannot connect to HTTP engines.</p>
                <p>For a separate server, allow this dashboard’s origin in the engine’s <code className="text-neutral-200">CORS_ORIGINS</code>:</p>
                <code className="block break-all rounded-lg bg-black/20 p-2 text-[var(--mint)]">{JSON.stringify([window.location.origin])}</code>
                <p>For sign-in, use WEB_USERNAME and WEB_PASSWORD, not your WebDAV credentials.</p>
              </div>
            </details>
          </div>

          <footer className="shrink-0 border-t border-white/10 bg-black/10 px-5 py-4 sm:px-6">
            <p className="mb-3 text-xs text-neutral-500">{credentialError || (mode === "custom" && !target ? urlError : "Your current server stays active until connection succeeds.")}</p>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={onClose} className="rounded-xl px-3 py-2 text-xs text-neutral-400 hover:bg-white/5 hover:text-white">Cancel</button>
              <div className="flex flex-1 justify-end gap-2 min-w-0">
                <button type="button" onClick={() => void run("test")} disabled={Boolean(busy || urlError || credentialError)} className="secondary-button px-3! sm:px-4! disabled:opacity-40"><Wifi size={16} />{busy === "test" ? "Checking…" : "Test connection"}</button>
                <button type="submit" disabled={Boolean(busy || urlError || credentialError)} className="primary-button px-3! sm:px-4! disabled:opacity-40">{busy === "connect" ? <Loader2 size={16} className="animate-spin" /> : <ArrowRight size={16} />}{busy === "connect" ? "Connecting…" : "Connect"}</button>
              </div>
            </div>
          </footer>
        </form>
      </div>
    </div>, document.body
  );
}
