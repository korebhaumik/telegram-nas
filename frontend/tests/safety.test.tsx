import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { getFinderMountUrl, normalizeServerUrl, setCustomServerUrl, testServerConnection, getAuthHeaders, getPreviewUrl, getStreamUrl, apiFetch, isLocalUrl } from "../lib/api";
import { useUploadManager } from "../hooks/useUploadManager";
import MarkdownViewer from "../components/preview/MarkdownViewer";
import { SystemStatsResponse } from "../lib/types";

const realFetch = globalThis.fetch;
let root: Root | null = null;
let container: HTMLDivElement;

beforeEach(() => {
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

test("Markdown strips scripts, handler attributes, external images and active links", async () => {
  root = createRoot(container);
  await act(async () => root!.render(<MarkdownViewer content={'<script>alert(1)</script><img src="https://evil.example" onerror="alert(1)"><a href="javascript:alert(1)">click</a>\n\n**safe**'} />));
  expect(container.querySelector("script")).toBeNull();
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("a")?.hasAttribute("href")).toBe(false);
  expect(container.textContent).toContain("safe");
});
