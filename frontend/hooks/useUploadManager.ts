"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { UploadTask } from "@/lib/types";
import { getApiBase, getAuthHeaders, cancelUpload } from "@/lib/api";

type QueuedTask = UploadTask & { parentPath: string; base: string };
type Running = { xhr: XMLHttpRequest | null; task: QueuedTask; cancelled: boolean };

/** Files above this size are sent as resumable parts so proxies with body limits accept them. */
export const RESUMABLE_THRESHOLD = 8 * 1024 * 1024;
const MAX_PART_RETRIES = 6;
const POLL_MS = 1000;

class UploadError extends Error {}
class Cancelled extends Error {}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function detail(xhr: XMLHttpRequest, fallback: string) {
  try { return JSON.parse(xhr.responseText).detail || fallback; } catch { return fallback; }
}

export function useUploadManager({ currentPath, onUploadSuccess }: { currentPath: string; onUploadSuccess: (path: string) => void }) {
  const [tasks, setTasks] = useState<UploadTask[]>([]);
  const pending = useRef<QueuedTask[]>([]);
  const active = useRef(new Map<string, Running>());
  const callback = useRef(onUploadSuccess);
  const mounted = useRef(true);
  useEffect(() => { callback.current = onUploadSuccess; }, [onUploadSuccess]);

  const setProgress = (id: string, loaded: number, total: number) => {
    if (mounted.current && total > 0) setTasks(prev => prev.map(t => t.id === id ? { ...t, progress: Math.min(99, Math.round(loaded / total * 100)) } : t));
  };

  /** One XHR, resolving with its status and body; rejects only on network failure or abort. */
  const send = (running: Running, method: string, url: string, body: Document | XMLHttpRequestBodyInit | null, onProgress?: (loaded: number) => void, contentType?: string) =>
    new Promise<XMLHttpRequest>((resolve, reject) => {
      if (running.cancelled) return reject(new Cancelled());
      const xhr = new XMLHttpRequest();
      running.xhr = xhr;
      xhr.open(method, url);
      for (const [name, value] of Object.entries(getAuthHeaders(running.task.base))) xhr.setRequestHeader(name, value);
      if (contentType) xhr.setRequestHeader("Content-Type", contentType);
      if (onProgress) xhr.upload.onprogress = event => onProgress(event.loaded);
      xhr.onload = () => resolve(xhr);
      xhr.onerror = () => reject(new UploadError("Network error"));
      xhr.onabort = () => reject(new Cancelled());
      xhr.send(body);
    });

  const single = async (running: Running) => {
    const { task } = running;
    const form = new FormData();
    form.append("file", task.file);
    form.append("parent_path", task.parentPath);
    form.append("upload_id", task.id);
    const xhr = await send(running, "POST", `${task.base}/api/files/upload`, form, loaded => setProgress(task.id, loaded, task.size));
    if (xhr.status < 200 || xhr.status >= 300) throw new UploadError(detail(xhr, `Upload failed (HTTP ${xhr.status})`));
  };

  const resumable = async (running: Running) => {
    const { task } = running;
    const root = `${task.base}/api/files/uploads`;
    const json = async (method: string, url: string, body?: unknown) => {
      const xhr = await send(running, method, url, body === undefined ? null : JSON.stringify(body), undefined, body === undefined ? undefined : "application/json");
      if (xhr.status < 200 || xhr.status >= 300) throw new UploadError(detail(xhr, `Upload failed (HTTP ${xhr.status})`));
      return JSON.parse(xhr.responseText);
    };
    const started = await json("POST", root, { upload_id: task.id, filename: task.name, size: task.size,
      parent_path: task.parentPath, mime_type: task.file.type || "application/octet-stream" });
    const partSize: number = started.part_size;
    let offset: number = started.received;
    let failures = 0;
    while (offset < task.size) {
      const end = Math.min(offset + partSize, task.size);
      try {
        const xhr = await send(running, "PUT", `${root}/${task.id}?offset=${offset}`, task.file.slice(offset, end),
          loaded => setProgress(task.id, offset + loaded, task.size), "application/octet-stream");
        if (xhr.status >= 200 && xhr.status < 300) {
          offset = JSON.parse(xhr.responseText).received;
          failures = 0;
          continue;
        }
        if (xhr.status !== 409 && xhr.status < 500) throw new UploadError(detail(xhr, `Upload failed (HTTP ${xhr.status})`));
      } catch (error) {
        if (!(error instanceof UploadError) || error.message !== "Network error") throw error;
      }
      // Network drop, offset mismatch or server error: back off, then resume where the server says.
      if (++failures > MAX_PART_RETRIES) throw new UploadError("Network error; upload paused too many times");
      await sleep(Math.min(30000, 500 * 2 ** failures));
      offset = (await json("GET", `${root}/${task.id}`)).received;
    }
    let state = await json("POST", `${root}/${task.id}/complete`);
    while (state.state === "publishing") {
      await sleep(POLL_MS);
      if (running.cancelled) throw new Cancelled();
      state = await json("GET", `${root}/${task.id}`);
    }
    if (state.state !== "complete") throw new UploadError(state.error || "Upload failed while publishing");
  };

  const pump = useCallback(function run() {
    while (mounted.current && active.current.size < 3 && pending.current.length) {
      const task = pending.current.shift()!;
      const running: Running = { xhr: null, task, cancelled: false };
      active.current.set(task.id, running);
      setTasks(prev => prev.map(t => t.id === task.id ? { ...t, status: "uploading" } : t));
      const finish = (error?: string) => {
        active.current.delete(task.id);
        if (!mounted.current) return;
        setTasks(prev => prev.map(t => t.id === task.id ? { ...t, progress: error ? t.progress : 100, status: error ? "failed" : "completed", error } : t));
        if (!error && task.base === getApiBase()) callback.current(task.parentPath);
        run();
      };
      (task.size > RESUMABLE_THRESHOLD ? resumable : single)(running).then(() => finish(), error => {
        if (error instanceof Cancelled) finish("Cancelled");
        else if (error instanceof UploadError && error.message === "Network error") finish("Network error; original file remains unchanged");
        else finish(error instanceof Error ? error.message : "Upload failed");
      });
    }
  // single/resumable only touch refs and state setters, so the queue pump stays stable.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    mounted.current = true;
    const uploads = active.current;
    return () => {
      mounted.current = false;
      pending.current = [];
      for (const running of uploads.values()) {
        running.cancelled = true;
        void cancelUpload(running.task.id, running.task.base).catch(() => {});
        running.xhr?.abort();
      }
      uploads.clear();
    };
  }, []);

  const addFiles = useCallback((files: File[]) => {
    const added: QueuedTask[] = files.map(file => ({ id: crypto.randomUUID(), file, name: file.name,
      size: file.size, progress: 0, status: "queued", parentPath: currentPath, base: getApiBase() }));
    pending.current.push(...added);
    setTasks(prev => [...prev, ...added]);
    pump();
  }, [currentPath, pump]);

  const cancelTask = useCallback((id: string) => {
    pending.current = pending.current.filter(t => t.id !== id);
    const running = active.current.get(id);
    if (running) {
      running.cancelled = true;
      void cancelUpload(id, running.task.base).then(result => {
        if (result.status === "not_pending" && mounted.current && running.task.base === getApiBase()) callback.current(running.task.parentPath);
      }).catch(() => { if (mounted.current) alert("Cancellation could not be confirmed by the backend. Refresh the directory to check whether publication completed."); });
      running.xhr?.abort();
    }
    setTasks(prev => prev.filter(t => t.id !== id));
  }, []);

  const clearCompleted = useCallback(() => setTasks(prev => prev.filter(t => t.status !== "completed")), []);
  return { tasks, addFiles, cancelTask, clearCompleted };
}
