import { DirectoryResponse, FileNode, SearchResponse, SystemStatsResponse } from "./types";

export const SERVER_URL_STORAGE_KEY = "nas_server_url";
const USERNAME_STORAGE_KEY = "nas_web_username";

/** The engine answered 401: the dashboard needs a sign-in, not a different server. */
export class AuthRequiredError extends Error {
  constructor() { super("Login required"); this.name = "AuthRequiredError"; }
}

/** The request never got an HTTP answer (engine down, DNS, CORS or TLS failure). */
export class EngineUnreachableError extends Error {
  constructor(cause?: unknown) { super(cause instanceof Error ? cause.message : "Engine unreachable"); this.name = "EngineUnreachableError"; }
}
const memoryStorage = new Map<string, string>();
function stored(kind: "local" | "session", key: string): string | null {
  try { return memoryStorage.get(`${kind}:${key}`) ?? (kind === "local" ? localStorage : sessionStorage).getItem(key); }
  catch { return memoryStorage.get(`${kind}:${key}`) || null; }
}
function save(kind: "local" | "session", key: string, value: string | null): void {
  memoryStorage.delete(`${kind}:${key}`);
  try {
    const storage = kind === "local" ? localStorage : sessionStorage;
    if (value === null) storage.removeItem(key); else storage.setItem(key, value);
  } catch {
    // Some browsers permit reads but reject writes (e.g. storage quota).
    if (value !== null) memoryStorage.set(`${kind}:${key}`, value);
  }
}
if (typeof window !== "undefined") window.addEventListener("storage", event => {
  if (event.key === SERVER_URL_STORAGE_KEY || event.key === null) window.dispatchEvent(new CustomEvent("nas_server_url_changed"));
});

export function normalizeServerUrl(value: string): string {
  if (!value.trim()) return "";
  const url = new URL(value.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTP(S) server URL without credentials, query, or fragment");
  }
  return url.toString().replace(/\/+$/, "");
}

export function getCustomServerUrl(): string {
  if (typeof window === "undefined") return "";
  try { return normalizeServerUrl(stored("local", SERVER_URL_STORAGE_KEY) || ""); }
  catch { return ""; }
}

export function isCustomServerUrlSet(): boolean {
  return Boolean(getCustomServerUrl());
}

function getDefaultApiBase(): string {
  return normalizeServerUrl(process.env.NEXT_PUBLIC_API_URL || "");
}

export function getApiBase(): string {
  return getCustomServerUrl() || getDefaultApiBase();
}

export function getDefaultApiUrl(): string {
  return getDefaultApiBase() || (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8080");
}

function connectionBase(target: string): string {
  // Blank selects the configured default, never the previously saved custom server.
  return normalizeServerUrl(target) || getDefaultApiBase();
}

export function getEffectiveApiUrl(): string {
  return getApiBase() || getDefaultApiUrl();
}

export function isLocalUrl(value?: string): boolean {
  try {
    const host = new URL(value || "").hostname;
    return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host);
  } catch { return false; }
}

function sessionKey(base = getApiBase()): string {
  return `nas_session:${normalizeServerUrl(base || getDefaultApiUrl())}`;
}

// Tokens live in sessionStorage, or in localStorage when the user chose to stay signed in.
function storedToken(key: string): string | null {
  return stored("session", key) || stored("local", key);
}

function saveToken(key: string, value: string | null, remember: boolean): void {
  save(remember ? "local" : "session", key, value);
  save(remember ? "session" : "local", key, null);
}

export function clearSession(base = getApiBase()): void {
  if (typeof window === "undefined") return;
  for (const key of [sessionKey(base), `${sessionKey(base)}:media`]) { save("session", key, null); save("local", key, null); }
}

export function getRememberedUsername(): string {
  if (typeof window === "undefined") return "";
  return stored("local", USERNAME_STORAGE_KEY) || "";
}

export function getAuthHeaders(base = getApiBase()): Record<string, string> {
  if (typeof window === "undefined") return {};
  const token = storedToken(sessionKey(base));
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function apiFetch(input: RequestInfo | URL, options: RequestInit = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  const base = new URL(getEffectiveApiUrl());
  // Relative fetch URLs resolve against the browser, not NEXT_PUBLIC_API_URL.
  const target = new URL(input instanceof Request ? input.url : String(input), typeof window !== "undefined" ? window.location.href : getDefaultApiUrl());
  if (target.origin === base.origin && target.pathname.startsWith(`${base.pathname.replace(/\/+$/, "")}/api/`) && !target.searchParams.has("access_token")) {
    for (const [name, value] of Object.entries(getAuthHeaders())) headers.set(name, value);
  }
  return fetch(input, { ...options, headers, cache: "no-store" });
}

export async function loginServer(target: string, username: string, password: string, remember = false): Promise<void> {
  const base = connectionBase(target);
  const effective = base || getDefaultApiUrl();
  if (new URL(effective).protocol !== "https:" && !isLocalUrl(effective)) {
    throw new Error("Remote login requires HTTPS to protect credentials and decrypted files");
  }
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""));
  const response = await fetch(`${base}/api/auth/session`, { method: "POST", headers: { Authorization: `Basic ${encoded}` }, signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    const reason = response.status === 401
      ? "Check the backend WEB_USERNAME and WEB_PASSWORD (not WebDAV credentials)."
      : typeof detail?.detail === "string" ? detail.detail : "Check the backend and any hosting-provider access protection.";
    throw new Error(`Login rejected by ${effective} (HTTP ${response.status}). ${reason}`);
  }
  const data = await response.json();
  if (typeof data.access_token !== "string" || !data.access_token || typeof data.media_token !== "string" || !data.media_token) {
    throw new Error(`Invalid login response from ${effective}; expected Telegram NAS session tokens.`);
  }
  saveToken(sessionKey(base), data.access_token, remember);
  saveToken(`${sessionKey(base)}:media`, data.media_token, remember);
  save("local", USERNAME_STORAGE_KEY, username);
}

export function getFinderMountUrl(stats?: SystemStatsResponse | null): string {
  if (stats?.config.webdav_enabled === false) return "";
  const advertised = stats?.config.webdav_url;
  if (advertised?.startsWith("http")) {
    if (isLocalUrl(advertised) && !isLocalUrl(getEffectiveApiUrl())) return ""; // requires a user-managed tunnel
    return advertised;
  }
  const configured = getApiBase();
  const origin = getDefaultApiUrl();
  const base = configured || (isLocalUrl(origin) && new URL(origin).port === "3000" ? "http://127.0.0.1:8080" : origin);
  return `${base}${advertised || stats?.config.webdav_mount_path || "/webdav"}`;
}

export function setCustomServerUrl(url: string): void {
  if (typeof window === "undefined") return;
  const clean = normalizeServerUrl(url);
  save("local", SERVER_URL_STORAGE_KEY, clean);
  window.dispatchEvent(new CustomEvent("nas_server_url_changed"));
}

export function clearCustomServerUrl(): void { setCustomServerUrl(""); }

export interface ConnectionTestResult {
  ok: boolean;
  statusText: string;
  latencyMs?: number;
  stats?: SystemStatsResponse;
  error?: string;
}

export async function testServerConnection(targetUrl?: string, username?: string, password?: string): Promise<ConnectionTestResult> {
  const start = performance.now();
  try {
    const base = targetUrl === undefined ? getApiBase() : connectionBase(targetUrl);
    const signedIn = Boolean(username && password);
    if (signedIn) await loginServer(base, username!, password!);
    const response = await fetch(`${base}/api/system/stats`, { headers: getAuthHeaders(base), signal: AbortSignal.timeout(8000), cache: "no-store" });
    if (!response.ok) {
      if (response.status === 401 && signedIn) {
        throw new Error("Login succeeded, but the backend rejected the new session (HTTP 401). Check for backend restarts, multiple replicas/workers, or a proxy stripping the Bearer Authorization header.");
      }
      throw new Error(response.status === 401 ? "Login required" : `HTTP ${response.status}`);
    }
    const stats: SystemStatsResponse = await response.json();
    if (!stats.storage || !stats.config) throw new Error("Endpoint is not a Telegram NAS server");
    return { ok: true, statusText: stats.config.mock_storage ? "Connected (mock storage; no Telegram)" : stats.status === "online" ? "Connected" : "Connected (storage degraded)", latencyMs: Math.round(performance.now() - start), stats };
  } catch (error) {
    return { ok: false, statusText: "Connection failed", error: error instanceof Error ? error.message : "Connection failed" };
  }
}

async function jsonRequest<T>(path: string, options?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await apiFetch(`${getApiBase()}${path}`, options); }
  catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new EngineUnreachableError(error);
  }
  if (response.status === 401) {
    clearSession(); // an expired or revoked token would otherwise be resent forever
    throw new AuthRequiredError();
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({ detail: response.statusText }));
    throw new Error(data.detail || `HTTP ${response.status}`);
  }
  return response.json();
}

export function fetchDirectory(path = "/", trash = false, signal?: AbortSignal): Promise<DirectoryResponse> {
  return jsonRequest(`/api/files?${new URLSearchParams({ path, trash: String(trash) })}`, { signal });
}

export function fetchTrashDirectory(id: number, signal?: AbortSignal): Promise<{ current: FileNode; items: FileNode[] }> {
  return jsonRequest(`/api/files/trash/${id}`, { signal });
}

export async function searchFiles(query: string, trash = false, signal?: AbortSignal): Promise<FileNode[]> {
  const response = await jsonRequest<SearchResponse>(`/api/files/search?${new URLSearchParams({ q: query, trash: String(trash) })}`, { signal });
  return response.results;
}

function post<T>(path: string, body?: object): Promise<T> {
  return jsonRequest(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
}

export function createFolder(path: string): Promise<{ status: string; node: FileNode }> { return post("/api/files/mkdir", { path }); }
export function renameNode(nodeId: number, newName: string): Promise<{ status: string; node: FileNode }> { return post("/api/files/rename", { node_id: nodeId, new_name: newName }); }
export function moveNode(nodeId: number, targetDirId: number): Promise<{ status: string; node: FileNode }> { return post("/api/files/move", { node_id: nodeId, target_dir_id: targetDirId }); }
export function deleteNode(nodeId: number, permanent = false): Promise<{ status: string; permanent: boolean }> { return jsonRequest(`/api/files/${nodeId}?permanent=${permanent}`, { method: "DELETE" }); }
export function restoreNode(nodeId: number): Promise<{ status: string }> { return post(`/api/files/restore/${nodeId}`); }
export async function cancelUpload(id: string, base = getApiBase()): Promise<{ status: string }> {
  const response = await fetch(`${base}/api/files/uploads/${id}`, { method: "DELETE", headers: getAuthHeaders(base) });
  if (!response.ok) throw new Error("Backend cancellation could not be confirmed");
  return response.json();
}
export function fetchSystemStats(signal?: AbortSignal): Promise<SystemStatsResponse> { return jsonRequest("/api/system/stats", { signal }); }
export function clearCache(): Promise<{ status: string; message: string }> { return post("/api/system/cache/clear"); }

function mediaUrl(path: string): string {
  const base = getApiBase();
  const token = typeof window !== "undefined" ? storedToken(`${sessionKey(base)}:media`) : null;
  return `${base}${path}${token ? `${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}` : ""}`;
}
function revisionQuery(revision?: number): string { return revision === undefined ? "" : `?revision=${revision}`; }
export function getDownloadUrl(nodeId: number, revision?: number): string { return mediaUrl(`/api/files/download/${nodeId}${revisionQuery(revision)}`); }
export function getPreviewUrl(nodeId: number, revision?: number): string { return mediaUrl(`/api/files/download/${nodeId}?inline=true${revision === undefined ? "" : `&revision=${revision}`}`); }
export function getStreamUrl(nodeId: number, revision?: number): string { return mediaUrl(`/api/files/stream/${nodeId}${revisionQuery(revision)}`); }
export function getUploadUrl(): string { return `${getApiBase()}/api/files/upload`; }
