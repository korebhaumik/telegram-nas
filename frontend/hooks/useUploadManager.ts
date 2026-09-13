"use client";

import { useState, useCallback } from "react";
import { UploadTask } from "@/lib/types";
import { getUploadUrl } from "@/lib/api";

interface UseUploadManagerProps {
  currentPath: string;
  onUploadSuccess: () => void;
}

export function useUploadManager({ currentPath, onUploadSuccess }: UseUploadManagerProps) {
  const [tasks, setTasks] = useState<UploadTask[]>([]);

  const startUpload = useCallback(
    (task: UploadTask) => {
      const formData = new FormData();
      formData.append("file", task.file);
      formData.append("parent_path", currentPath);

      const xhr = new XMLHttpRequest();
      xhr.open("POST", getUploadUrl());

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          const percent = Math.round((e.loaded / e.total) * 100);
          setTasks((prev) =>
            prev.map((t) =>
              t.id === task.id
                ? { ...t, progress: Math.min(percent, 99), status: "uploading" }
                : t
            )
          );
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          setTasks((prev) =>
            prev.map((t) =>
              t.id === task.id
                ? { ...t, progress: 100, status: "completed" }
                : t
            )
          );
          onUploadSuccess();
        } else {
          let errorMsg = "Upload failed";
          try {
            const res = JSON.parse(xhr.responseText);
            if (res.detail) errorMsg = res.detail;
          } catch {
            // fallback
          }
          setTasks((prev) =>
            prev.map((t) =>
              t.id === task.id
                ? { ...t, status: "failed", error: errorMsg }
                : t
            )
          );
        }
      };

      xhr.onerror = () => {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === task.id
              ? { ...t, status: "failed", error: "Network error during upload" }
              : t
          )
        );
      };

      // Save xhr instance to task
      setTasks((prev) =>
        prev.map((t) => (t.id === task.id ? { ...t, xhr } : t))
      );

      xhr.send(formData);
    },
    [currentPath, onUploadSuccess]
  );

  const addFiles = useCallback(
    (files: File[]) => {
      const newTasks: UploadTask[] = files.map((file) => ({
        id: `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
        file,
        name: file.name,
        size: file.size,
        progress: 0,
        status: "queued",
      }));

      setTasks((prev) => [...prev, ...newTasks]);

      // Trigger upload for all new tasks
      newTasks.forEach((task) => {
        startUpload(task);
      });
    },
    [startUpload]
  );

  const cancelTask = useCallback((taskId: string) => {
    setTasks((prev) => {
      const target = prev.find((t) => t.id === taskId);
      if (target && target.xhr) {
        target.xhr.abort();
      }
      return prev.filter((t) => t.id !== taskId);
    });
  }, []);

  const clearCompleted = useCallback(() => {
    setTasks((prev) => prev.filter((t) => t.status !== "completed"));
  }, []);

  return {
    tasks,
    addFiles,
    cancelTask,
    clearCompleted,
  };
}
