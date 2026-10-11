"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { UploadTask } from "@/lib/types";
import { getApiBase, getAuthHeaders, cancelUpload } from "@/lib/api";

type QueuedTask = UploadTask & { parentPath: string; base: string };

export function useUploadManager({ currentPath, onUploadSuccess }: { currentPath: string; onUploadSuccess: (path: string) => void }) {
  const [tasks, setTasks] = useState<UploadTask[]>([]);
  const pending = useRef<QueuedTask[]>([]);
  const active = useRef(new Map<string, { xhr: XMLHttpRequest; task: QueuedTask }>());
  const callback = useRef(onUploadSuccess);
  const mounted = useRef(true);
  useEffect(() => { callback.current = onUploadSuccess; }, [onUploadSuccess]);

  const pump = useCallback(function run() {
    while (mounted.current && active.current.size < 3 && pending.current.length) {
      const task = pending.current.shift()!;
      const xhr = new XMLHttpRequest();
      active.current.set(task.id, { xhr, task });
      setTasks(prev => prev.map(t => t.id === task.id ? { ...t, status: "uploading", xhr } : t));
      const form = new FormData();
      form.append("file", task.file);
      form.append("parent_path", task.parentPath);
      form.append("upload_id", task.id);
      xhr.open("POST", `${task.base}/api/files/upload`);
      for (const [name, value] of Object.entries(getAuthHeaders(task.base))) xhr.setRequestHeader(name, value);
      xhr.upload.onprogress = event => {
        if (mounted.current && event.lengthComputable) setTasks(prev => prev.map(t => t.id === task.id ? { ...t, progress: Math.min(99, Math.round(event.loaded/event.total*100)) } : t));
      };
      const finish = (error?: string) => {
        active.current.delete(task.id);
        if (!mounted.current) return;
        setTasks(prev => prev.map(t => t.id === task.id ? { ...t, progress: error ? t.progress : 100, status: error ? "failed" : "completed", error } : t));
        if (!error && task.base === getApiBase()) callback.current(task.parentPath);
        run();
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) finish();
        else {
          let message = `Upload failed (HTTP ${xhr.status})`;
          try { message = JSON.parse(xhr.responseText).detail || message; } catch { /* use status */ }
          finish(message);
        }
      };
      xhr.onerror = () => finish("Network error; original file remains unchanged");
      xhr.onabort = () => finish("Cancelled");
      xhr.send(form);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const uploads = active.current;
    return () => {
      mounted.current = false;
      pending.current = [];
      for (const { xhr, task } of uploads.values()) {
        void cancelUpload(task.id, task.base).catch(() => {});
        xhr.abort();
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
      void cancelUpload(id, running.task.base).then(result => {
        if (result.status === "not_pending" && mounted.current && running.task.base === getApiBase()) callback.current(running.task.parentPath);
      }).catch(() => { if (mounted.current) alert("Cancellation could not be confirmed by the backend. Refresh the directory to check whether publication completed."); });
      running.xhr.abort();
    }
    setTasks(prev => prev.filter(t => t.id !== id));
  }, []);

  const clearCompleted = useCallback(() => setTasks(prev => prev.filter(t => t.status !== "completed")), []);
  return { tasks, addFiles, cancelTask, clearCompleted };
}
