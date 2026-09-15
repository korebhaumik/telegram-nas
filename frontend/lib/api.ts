import { DirectoryResponse, FileNode, SearchResponse, SystemStatsResponse } from "./types";

export const SERVER_URL_STORAGE_KEY = "nas_server_url";

export function getCustomServerUrl(): string {
  if (typeof window === "undefined") return "";
  return localStorage.getItem(SERVER_URL_STORAGE_KEY) || "";
}

export function isCustomServerUrlSet(): boolean {
  return Boolean(getCustomServerUrl().trim());
}

export function getApiBase(): string {
  if (typeof window !== "undefined") {
    const custom = localStorage.getItem(SERVER_URL_STORAGE_KEY);
    if (custom && custom.trim()) {
      return custom.trim().replace(/\/+$/, "");
    }
  }
  const envUrl = process.env.NEXT_PUBLIC_API_URL;
  if (envUrl && envUrl.trim()) {
    return envUrl.trim().replace(/\/+$/, "");
  }
  return "";
}

export function isLocalUrl(urlString?: string): boolean {
  if (!urlString || !urlString.trim()) return false;
  try {
    const formatted = urlString.includes("://") ? urlString : `http://${urlString}`;
    const url = new URL(formatted);
    const host = url.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".local")
    );
  } catch {
    const lower = urlString.toLowerCase();
    return lower.includes("localhost") || lower.includes("127.0.0.1") || lower.includes("0.0.0.0");
  }
}

export function getDefaultApiUrl(): string {
  if (process.env.NEXT_PUBLIC_API_URL && process.env.NEXT_PUBLIC_API_URL.trim()) {
    return process.env.NEXT_PUBLIC_API_URL.trim().replace(/\/+$/, "");
  }
  if (typeof window !== "undefined" && window.location.origin) {
    return window.location.origin;
  }
  return "http://127.0.0.1:8080";
}

export function getEffectiveApiUrl(): string {
  const custom = getCustomServerUrl();
  if (custom && custom.trim()) {
    return custom.trim().replace(/\/+$/, "");
  }
  return getDefaultApiUrl();
}

export function getFinderMountUrl(stats?: SystemStatsResponse | null): string {
  const custom = getCustomServerUrl().trim();
  const envUrl = (process.env.NEXT_PUBLIC_API_URL || "").trim();

  let configuredServer = "";
  if (custom) {
    configuredServer = custom;
  } else if (envUrl) {
    configuredServer = envUrl;
  } else if (typeof window !== "undefined" && window.location.origin) {
    const hostname = window.location.hostname;
    const isLocal = !hostname || hostname === "localhost" || hostname === "127.0.0.1" || hostname === "0.0.0.0";
    if (!isLocal) {
      configuredServer = window.location.origin;
    }
  }

  // If a server is configured, correspond to the actual server mount
  if (configuredServer) {
    const cleanBase = configuredServer.replace(/\/+$/, "");
    if (stats?.config?.webdav_standalone_port && stats?.config?.webdav_port) {
      try {
        const u = new URL(cleanBase);
        return `${u.protocol}//${u.hostname}:${stats.config.webdav_port}`;
      } catch {
        return `${cleanBase}:${stats.config.webdav_port}`;
      }
    }
    const mountPath = stats?.config?.webdav_mount_path || "/webdav";
    const cleanMountPath = mountPath.startsWith("/") ? mountPath : `/${mountPath}`;
    return `${cleanBase}${cleanMountPath}`;
  }

  // If not configured, fall back to local mount
  const localPort = stats?.config?.webdav_port || 8081;
  return `http://127.0.0.1:${localPort}`;
}

export function setCustomServerUrl(url: string): void {
  if (typeof window === "undefined") return;
  const cleanUrl = url.trim().replace(/\/+$/, "");
  if (cleanUrl) {
    localStorage.setItem(SERVER_URL_STORAGE_KEY, cleanUrl);
  } else {
    localStorage.removeItem(SERVER_URL_STORAGE_KEY);
  }
  window.dispatchEvent(new CustomEvent("nas_server_url_changed", { detail: { url: cleanUrl } }));
}

export function clearCustomServerUrl(): void {
  if (typeof window === "undefined") return;
  localStorage.removeItem(SERVER_URL_STORAGE_KEY);
  window.dispatchEvent(new CustomEvent("nas_server_url_changed", { detail: { url: "" } }));
}

export interface ConnectionTestResult {
  ok: boolean;
  statusText: string;
  latencyMs?: number;
  stats?: SystemStatsResponse;
  error?: string;
}

export async function testServerConnection(targetUrl?: string): Promise<ConnectionTestResult> {
  const base = targetUrl !== undefined ? targetUrl.trim().replace(/\/+$/, "") : getApiBase();
  const endpoint = `${base}/api/system/stats`;
  const start = performance.now();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(endpoint, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    clearTimeout(timeoutId);
    const latencyMs = Math.round(performance.now() - start);

    if (!res.ok) {
      return {
        ok: false,
        statusText: `HTTP ${res.status}: ${res.statusText}`,
        latencyMs,
        error: `Server responded with HTTP ${res.status} (${res.statusText})`,
      };
    }

    const data: SystemStatsResponse = await res.json();
    return {
      ok: true,
      statusText: "Connected",
      latencyMs,
      stats: data,
    };
  } catch (err: unknown) {
    const latencyMs = Math.round(performance.now() - start);
    let errorMsg = err instanceof Error ? err.message : "Failed to reach server";
    const errName = err instanceof Error ? err.name : "";
    if (errName === "AbortError") {
      errorMsg = "Connection timed out after 8 seconds";
    } else if (errorMsg.includes("Failed to fetch") || errorMsg.includes("NetworkError")) {
      errorMsg = "Unable to reach server. Check the URL and ensure CORS_ORIGINS on the backend includes this frontend origin.";
    }
    return {
      ok: false,
      statusText: "Connection Failed",
      latencyMs,
      error: errorMsg,
    };
  }
}

export async function fetchDirectory(path: string = "/", trash: boolean = false): Promise<DirectoryResponse> {
  const params = new URLSearchParams();
  if (trash) {
    params.set("trash", "true");
  } else {
    params.set("path", path);
  }

  const res = await fetch(`${getApiBase()}/api/files?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Failed to load directory: ${res.statusText}`);
  }
  return res.json();
}

export async function searchFiles(query: string, trash: boolean = false): Promise<FileNode[]> {
  const params = new URLSearchParams({ q: query });
  if (trash) params.set("trash", "true");

  const res = await fetch(`${getApiBase()}/api/files/search?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Failed to search: ${res.statusText}`);
  }
  const data: SearchResponse = await res.json();
  return data.results;
}

export async function createFolder(path: string): Promise<{ status: string; node: FileNode }> {
  const res = await fetch(`${getApiBase()}/api/files/mkdir`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || "Failed to create directory");
  }
  return res.json();
}

export async function renameNode(nodeId: number, newName: string): Promise<{ status: string; node: FileNode }> {
  const res = await fetch(`${getApiBase()}/api/files/rename`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ node_id: nodeId, new_name: newName }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || "Failed to rename");
  }
  return res.json();
}

export async function moveNode(nodeId: number, targetDirId: number): Promise<{ status: string; node: FileNode }> {
  const res = await fetch(`${getApiBase()}/api/files/move`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ node_id: nodeId, target_dir_id: targetDirId }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || "Failed to move");
  }
  return res.json();
}

export async function deleteNode(nodeId: number, permanent: boolean = false): Promise<{ status: string; permanent: boolean }> {
  const res = await fetch(`${getApiBase()}/api/files/${nodeId}?permanent=${permanent}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || "Failed to delete item");
  }
  return res.json();
}

export async function restoreNode(nodeId: number): Promise<{ status: string }> {
  const res = await fetch(`${getApiBase()}/api/files/restore/${nodeId}`, {
    method: "POST",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || "Failed to restore item");
  }
  return res.json();
}

export async function fetchSystemStats(): Promise<SystemStatsResponse> {
  const res = await fetch(`${getApiBase()}/api/system/stats`);
  if (!res.ok) {
    throw new Error(`Failed to fetch system stats: ${res.statusText}`);
  }
  return res.json();
}

export async function clearCache(): Promise<{ status: string; message: string }> {
  const res = await fetch(`${getApiBase()}/api/system/cache/clear`, {
    method: "POST",
  });
  if (!res.ok) {
    throw new Error(`Failed to clear cache: ${res.statusText}`);
  }
  return res.json();
}

export function getDownloadUrl(nodeId: number): string {
  return `${getApiBase()}/api/files/download/${nodeId}`;
}

export function getPreviewUrl(nodeId: number): string {
  return `${getApiBase()}/api/files/download/${nodeId}?inline=true`;
}

export function getStreamUrl(nodeId: number): string {
  return `${getApiBase()}/api/files/stream/${nodeId}`;
}

export function getUploadUrl(): string {
  return `${getApiBase()}/api/files/upload`;
}
