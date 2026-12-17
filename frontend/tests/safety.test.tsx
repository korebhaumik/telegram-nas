import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { getFinderMountUrl, normalizeServerUrl, setCustomServerUrl, testServerConnection, getAuthHeaders, getPreviewUrl, getStreamUrl, apiFetch, isLocalUrl, loginServer, fetchDirectory } from "../lib/api";
import { useUploadManager, RESUMABLE_THRESHOLD } from "../hooks/useUploadManager";
import MarkdownViewer from "../components/preview/MarkdownViewer";
import { SystemStatsResponse } from "../lib/types";

const realFetch = globalThis.fetch;
const originalApiUrl = process.env.NEXT_PUBLIC_API_URL;
let root: Root | null = null;
let container: HTMLDivElement;

beforeEach(() => {
  delete process.env.NEXT_PUBLIC_API_URL;
  localStorage.clear();
  sessionStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  globalThis.fetch = mock(async () => new Response(JSON.stringify({ status: "online", storage: {}, config: {} }), { headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container.remove();
  globalThis.fetch = realFetch;
  if (originalApiUrl === undefined) delete process.env.NEXT_PUBLIC_API_URL;
  else process.env.NEXT_PUBLIC_API_URL = originalApiUrl;
});

test("URL validation forbids active schemes and embedded credentials", () => {
  for (const value of ["javascript:alert(1)", "https://user:password@example.com", "https://example.com?x=1"]) {
    expect(() => normalizeServerUrl(value)).toThrow();
  }
  expect(normalizeServerUrl("https://example.com/base/")).toBe("https://example.com/base");
});

test("blank connection test uses default rather than old custom endpoint", async () => {
  setCustomServerUrl("https://old.example.com");
  await testServerConnection("");
  expect(globalThis.fetch).toHaveBeenCalledWith("/api/system/stats", expect.anything());
});

test("default cloud login and API requests share the configured endpoint and session", async () => {
  process.env.NEXT_PUBLIC_API_URL = "https://engine.example.com/";
  setCustomServerUrl("https://old.example.com");
  globalThis.fetch = mock(async (input: RequestInfo | URL) => String(input).endsWith("/api/auth/session")
    ? Response.json({ access_token: "write-token", media_token: "read-token" })
    : Response.json({ status: "online", storage: {}, config: {} })) as unknown as typeof fetch;
  const result = await testServerConnection("", "admin", "test-password");
  expect(result.ok).toBe(true);
  const calls = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls;
  expect(calls[0][0]).toBe("https://engine.example.com/api/auth/session");
  expect(calls[0][1].headers.Authorization).toStartWith("Basic ");
  expect(calls[1][0]).toBe("https://engine.example.com/api/system/stats");
  expect(calls[1][1].headers.Authorization).toBe("Bearer write-token");
  // Login to the default did not change the selected custom server.
  expect(getAuthHeaders()).toEqual({});
  setCustomServerUrl("");
  await fetchDirectory();
  expect(calls[2][0]).toBe("https://engine.example.com/api/files?path=%2F&trash=false");
  expect(calls[2][1].headers.get("Authorization")).toBe("Bearer write-token");
  expect(getPreviewUrl(1)).toContain("access_token=read-token");
});

test("explicit custom login and canonical session keys work independently of the default", async () => {
  process.env.NEXT_PUBLIC_API_URL = "https://default.example.com";
  globalThis.fetch = mock(async () => Response.json({ access_token: "custom-token", media_token: "media-token" })) as unknown as typeof fetch;
  await loginServer("https://custom.example.com/", "admin", "test-password");
  expect(getAuthHeaders("https://custom.example.com/")).toEqual({ Authorization: "Bearer custom-token" });
  expect(getAuthHeaders("")).toEqual({});
  expect(globalThis.fetch).toHaveBeenCalledWith("https://custom.example.com/api/auth/session", expect.anything());
});

test("auth diagnostics distinguish rejected credentials from rejected fresh sessions", async () => {
  globalThis.fetch = mock(async () => new Response("", { status: 401 })) as unknown as typeof fetch;
  let result = await testServerConnection("https://engine.example.com", "admin", "test-password");
  expect(result.error).toContain("Login rejected by https://engine.example.com (HTTP 401)");
  expect(result.error).toContain("WEB_USERNAME and WEB_PASSWORD");
  globalThis.fetch = mock(async (input: RequestInfo | URL) => String(input).endsWith("/api/auth/session")
    ? Response.json({ access_token: "write-token", media_token: "read-token" })
    : new Response("", { status: 401 })) as unknown as typeof fetch;
  result = await testServerConnection("https://engine.example.com", "admin", "test-password");
  expect(result.error).toContain("Login succeeded, but the backend rejected the new session");
});

test("invalid login payloads do not store bogus session tokens", async () => {
  globalThis.fetch = mock(async () => Response.json({ status: "ok" })) as unknown as typeof fetch;
  const result = await testServerConnection("https://engine.example.com", "admin", "test-password");
  expect(result.error).toContain("Invalid login response");
  expect(getAuthHeaders("https://engine.example.com")).toEqual({});
});

test("sessions survive browsers that allow storage reads but reject writes", async () => {
  const prototype = window.Storage.prototype;
  const originalSet = prototype.setItem;
  sessionStorage.setItem("nas_session:https://engine.example.com", "stale-token");
  globalThis.fetch = mock(async () => Response.json({ access_token: "fresh-token", media_token: "media-token" })) as unknown as typeof fetch;
  try {
    prototype.setItem = () => { throw new Error("Storage quota exceeded"); };
    await loginServer("https://engine.example.com", "admin", "test-password");
    expect(getAuthHeaders("https://engine.example.com")).toEqual({ Authorization: "Bearer fresh-token" });
  } finally {
    prototype.setItem = originalSet;
    // Successful writes clear the in-memory fallback too.
    await loginServer("https://engine.example.com", "admin", "test-password");
  }
});

test("sessions are scoped by server and media never receives the write token", () => {
  sessionStorage.setItem("nas_session:http://localhost:3000", "write-token");
  sessionStorage.setItem("nas_session:http://localhost:3000:media", "read-token");
  expect(getAuthHeaders()).toEqual({ Authorization: "Bearer write-token" });
  expect(getPreviewUrl(1)).toContain("access_token=read-token");
  expect(getPreviewUrl(1)).not.toContain("write-token");
  setCustomServerUrl("https://other.example.com");
  expect(getAuthHeaders()).toEqual({});
});

test("stale preview requests never receive another server's write token", async () => {
  setCustomServerUrl("https://new.example.com");
  sessionStorage.setItem("nas_session:https://new.example.com", "new-write-token");
  await apiFetch("https://old.example.com/api/files/download/1");
  let headers = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0][1].headers as Headers;
  expect(headers.get("Authorization")).toBeNull();
  await apiFetch("https://new.example.com/api/files");
  headers = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[1][1].headers as Headers;
  expect(headers.get("Authorization")).toBe("Bearer new-write-token");
});

test("relative frontend requests never receive a remote backend session", async () => {
  process.env.NEXT_PUBLIC_API_URL = "https://engine.example.com";
  sessionStorage.setItem("nas_session:https://engine.example.com", "backend-token");
  await apiFetch("/api/system/stats");
  const headers = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls[0][1].headers as Headers;
  expect(headers.get("Authorization")).toBeNull();
});

test("media URLs pin revisions and LAN names are not treated as secure loopback", () => {
  expect(getStreamUrl(1, 7)).toContain("revision=7");
  expect(getPreviewUrl(1, 7)).toContain("inline=true&revision=7");
  expect(isLocalUrl("http://nas.local")).toBe(false);
});

test("cross-tab server changes notify mounted views", () => {
  const listener = mock(() => {});
  window.addEventListener("nas_server_url_changed", listener);
  window.dispatchEvent(new window.StorageEvent("storage", { key: "nas_server_url" }));
  expect(listener).toHaveBeenCalledTimes(1);
  window.removeEventListener("nas_server_url_changed", listener);
});

test("Finder URLs honor integrated, disabled and loopback standalone modes", () => {
  expect(getFinderMountUrl()).toBe("http://127.0.0.1:8080/webdav");
  const stats = { config: { webdav_enabled: false } } as SystemStatsResponse;
  expect(getFinderMountUrl(stats)).toBe("");
  setCustomServerUrl("https://remote.example.com");
  expect(getFinderMountUrl({ config: { webdav_url: "/dav", webdav_enabled: true } } as SystemStatsResponse)).toBe("https://remote.example.com/dav");
  expect(getFinderMountUrl({ config: { webdav_url: "http://127.0.0.1:8081", webdav_enabled: true } } as SystemStatsResponse)).toBe("");
});

class FakeXHR {
  static instances: FakeXHR[] = [];
  status = 200;
  responseText = "{}";
  url = "";
  body: FormData | null = null;
  upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() { FakeXHR.instances.push(this); }
  open(_method: string, url: string) { this.url = url; }
  setRequestHeader() {}
  send(body: FormData) { this.body = body; }
  abort() { this.onabort?.(); }
}

test("upload queue is bounded and captures destination while using latest completion callback", async () => {
  Object.defineProperty(globalThis, "XMLHttpRequest", { value: FakeXHR, configurable: true });
  FakeXHR.instances = [];
  let manager: ReturnType<typeof useUploadManager> | null = null;
  const first = mock(() => {});
  const latest = mock(() => {});
  function Harness({ path, callback }: { path: string; callback: (path: string) => void }) {
    manager = useUploadManager({ currentPath: path, onUploadSuccess: callback });
    return null;
  }
  root = createRoot(container);
  await act(async () => root!.render(<Harness path="/original" callback={first} />));
  await act(async () => manager!.addFiles([1, 2, 3, 4].map(i => new File(["bytes"], `${i}.txt`))));
  expect(FakeXHR.instances).toHaveLength(3);
  expect(manager!.tasks.filter(t => t.status === "queued")).toHaveLength(1);
  await act(async () => root!.render(<Harness path="/new-folder" callback={latest} />));
  await act(async () => FakeXHR.instances[0].onload?.());
  expect(FakeXHR.instances).toHaveLength(4);
  expect(FakeXHR.instances[3].body!.get("parent_path")).toBe("/original");
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledWith("/original");
});

test("large uploads are sent as ordered parts and resume after a dropped part", async () => {
  const size = RESUMABLE_THRESHOLD + 5;
  const part = 4 * 1024 * 1024;
  let received = 0;
  let dropped = false;
  const calls: string[] = [];
  class ServerXHR {
    status = 200;
    responseText = "{}";
    method = "";
    url = "";
    upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    open(method: string, url: string) { this.method = method; this.url = url; }
    setRequestHeader() {}
    abort() { this.onabort?.(); }
    send(body: Blob | string | null) {
      const path = new URL(this.url, "http://nas.test").pathname + new URL(this.url, "http://nas.test").search;
      calls.push(`${this.method} ${path}`);
      setTimeout(() => {
        const reply = (data: object, status = 200) => { this.status = status; this.responseText = JSON.stringify(data); this.onload?.(); };
        const view = () => ({ state: received === size && this.method === "POST" ? "complete" : "receiving", received, size, part_size: part });
        if (this.method === "POST" && path === "/api/files/uploads") return reply(view());
        if (this.method === "PUT") {
          const offset = Number(new URL(this.url, "http://nas.test").searchParams.get("offset"));
          if (offset !== received) return reply({ detail: `resume at ${received}` }, 409);
          if (offset === part && !dropped) { dropped = true; received += 1000; return this.onerror?.(); }
          received += (body as Blob).size;
          return reply({ received });
        }
        if (this.method === "GET") return reply(view());
        if (path.endsWith("/complete")) return reply({ ...view(), state: "complete" }, 202);
        reply({ detail: "unexpected" }, 500);
      }, 0);
    }
  }
  Object.defineProperty(globalThis, "XMLHttpRequest", { value: ServerXHR, configurable: true });
  let manager: ReturnType<typeof useUploadManager> | null = null;
  const done = mock(() => {});
  function Harness() {
    manager = useUploadManager({ currentPath: "/", onUploadSuccess: done });
    return null;
  }
  root = createRoot(container);
  await act(async () => root!.render(<Harness />));
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => realTimeout(fn, 0)) as typeof setTimeout;
  try {
    await act(async () => manager!.addFiles([new File([new Uint8Array(size)], "big.bin")]));
    for (let i = 0; i < 50 && !done.mock.calls.length; i++) await act(async () => { await new Promise(r => realTimeout(r, 5)); });
  } finally {
    globalThis.setTimeout = realTimeout;
  }
  expect(done).toHaveBeenCalledWith("/");
  expect(received).toBe(size);
  expect(calls.filter(c => c.startsWith("PUT")).map(c => c.split("offset=")[1])).toEqual(["0", String(part), String(part + 1000)]);
  expect(calls).toContain(`GET /api/files/uploads/${manager!.tasks[0].id}`);
  expect(manager!.tasks[0].status).toBe("completed");
});

test("Markdown strips scripts, handler attributes, external images and active links", async () => {
  root = createRoot(container);
  await act(async () => root!.render(<MarkdownViewer content={'<script>alert(1)</script><img src="https://evil.example" onerror="alert(1)"><a href="javascript:alert(1)">click</a>\n\n**safe**'} />));
  expect(container.querySelector("script")).toBeNull();
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("a")?.hasAttribute("href")).toBe(false);
  expect(container.textContent).toContain("safe");
});
