"use client";

import React, { useState } from "react";
import { Eye, EyeOff, Loader2, LockKeyhole, LogIn, Server } from "lucide-react";
import { getApiBase, getEffectiveApiUrl, getRememberedUsername, loginServer } from "@/lib/api";

interface SignInPanelProps {
  /** Opens the server picker, for when this is the wrong engine. */
  onChangeServer: () => void;
}

const inputClass = "w-full rounded-xl border border-white/10 bg-black/20 px-3.5 py-3 text-sm text-neutral-100 placeholder:text-neutral-500 focus:outline-none focus:border-[var(--mint)] disabled:opacity-50";

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** Shown in place of the file list when the engine answers 401, so signing in is one step. */
export default function SignInPanel({ onChangeServer }: SignInPanelProps) {
  const [username, setUsername] = useState(() => getRememberedUsername() || "admin");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const server = getEffectiveApiUrl();

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !username.trim() || !password) return;
    setBusy(true);
    setError("");
    try {
      await loginServer(getApiBase(), username.trim(), password, remember);
      setPassword("");
      // Every view already reloads on this event, so the sidebar and files refresh together.
      window.dispatchEvent(new CustomEvent("nas_server_url_changed"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed");
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-[400px] items-center justify-center p-4 sm:p-8">
      <form onSubmit={submit} aria-labelledby="sign-in-title" className="w-full max-w-sm rounded-3xl border border-[var(--mint)]/15 bg-[#101b20]/80 p-6 shadow-2xl">
        <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--mint)]/20 bg-[var(--mint)]/10 text-[var(--mint)]">
          <LockKeyhole size={22} />
        </div>
        <h3 id="sign-in-title" className="text-lg font-semibold tracking-tight text-white">Sign in to your vault</h3>
        <p className="mt-1 text-xs leading-relaxed text-neutral-400">
          <span className="font-mono text-neutral-300">{hostOf(server)}</span> is online and needs your web login.
        </p>

        <fieldset disabled={busy} className="mt-5 space-y-3">
          <div>
            <label htmlFor="sign-in-username" className="mb-1.5 block text-xs text-neutral-300">Username</label>
            <input id="sign-in-username" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={e => { setUsername(e.target.value); setError(""); }} className={inputClass} />
          </div>
          <div>
            <label htmlFor="sign-in-password" className="mb-1.5 block text-xs text-neutral-300">Password</label>
            <div className="relative">
              <input id="sign-in-password" type={showPassword ? "text" : "password"} autoComplete="current-password" autoFocus value={password} onChange={e => { setPassword(e.target.value); setError(""); }} className={`${inputClass} pr-12`} />
              <button type="button" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)} className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-neutral-400 hover:text-white">
                {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>
          </div>
          <label className="flex cursor-pointer items-center gap-2.5 pt-1 text-xs text-neutral-300">
            <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} className="h-4 min-h-4! w-4 shrink-0 accent-[var(--mint)]" />
            Keep me signed in on this device
          </label>
        </fieldset>

        <div aria-live="polite">{error && <p role="alert" className="mt-3 break-words text-xs leading-relaxed text-rose-300">{error}</p>}</div>

        <button type="submit" disabled={busy || !username.trim() || !password} className="primary-button mt-5 w-full justify-center disabled:opacity-40">
          {busy ? <Loader2 size={16} className="animate-spin" /> : <LogIn size={16} />}
          <span>{busy ? "Signing in…" : "Sign in"}</span>
        </button>
        <button type="button" onClick={onChangeServer} className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl py-2 text-xs text-neutral-400 hover:bg-white/5 hover:text-white">
          <Server size={14} />Use a different server
        </button>
      </form>
    </div>
  );
}
