import { DirectoryResponse, FileNode, SearchResponse, SystemStatsResponse } from "./types";

const API_BASE = "";

export async function fetchDirectory(path: string = "/", trash: boolean = false): Promise<DirectoryResponse> {
  const params = new URLSearchParams();
  if (trash) {
    params.set("trash", "true");
  } else {
    params.set("path", path);
  }

  const res = await fetch(`${API_BASE}/api/files?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Failed to load directory: ${res.statusText}`);
  }
  return res.json();
}

export async function searchFiles(query: string, trash: boolean = false): Promise<FileNode[]> {
  const params = new URLSearchParams({ q: query });
  if (trash) params.set("trash", "true");

  const res = await fetch(`${API_BASE}/api/files/search?${params.toString()}`);
  if (!res.ok) {
    throw new Error(`Failed to search: ${res.statusText}`);
  }
  const data: SearchResponse = await res.json();
  return data.results;
}

export async function createFolder(path: string): Promise<{ status: string; node: FileNode }> {
  const res = await fetch(`${API_BASE}/api/files/mkdir`, {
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
  const res = await fetch(`${API_BASE}/api/files/rename`, {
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
  const res = await fetch(`${API_BASE}/api/files/move`, {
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
  const res = await fetch(`${API_BASE}/api/files/${nodeId}?permanent=${permanent}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || "Failed to delete item");
  }
  return res.json();
}

export async function restoreNode(nodeId: number): Promise<{ status: string }> {
  const res = await fetch(`${API_BASE}/api/files/restore/${nodeId}`, {
    method: "POST",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || "Failed to restore item");
  }
  return res.json();
}

export async function fetchSystemStats(): Promise<SystemStatsResponse> {
  const res = await fetch(`${API_BASE}/api/system/stats`);
  if (!res.ok) {
    throw new Error(`Failed to fetch system stats: ${res.statusText}`);
  }
  return res.json();
}

export async function clearCache(): Promise<{ status: string; message: string }> {
  const res = await fetch(`${API_BASE}/api/system/cache/clear`, {
    method: "POST",
  });
  if (!res.ok) {
    throw new Error(`Failed to clear cache: ${res.statusText}`);
  }
  return res.json();
}

export function getDownloadUrl(nodeId: number): string {
  return `${API_BASE}/api/files/download/${nodeId}`;
}

export function getStreamUrl(nodeId: number): string {
  return `${API_BASE}/api/files/stream/${nodeId}`;
}
