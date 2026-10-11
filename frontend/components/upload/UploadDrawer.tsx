"use client";

import React, { useState } from "react";
import { 
  ChevronDown, 
  ChevronUp, 
  X, 
  UploadCloud, 
  CheckCircle2, 
  AlertCircle
} from "lucide-react";
import { UploadTask } from "@/lib/types";
import { formatBytes } from "@/lib/utils";

interface UploadDrawerProps {
  tasks: UploadTask[];
  onCancelTask: (taskId: string) => void;
  onClearCompleted: () => void;
}

export default function UploadDrawer({
  tasks,
  onCancelTask,
  onClearCompleted,
}: UploadDrawerProps) {
  const [isMinimized, setIsMinimized] = useState(false);

  if (!tasks || tasks.length === 0) return null;

  const activeCount = tasks.filter((t) => t.status !== "completed" && t.status !== "failed").length;
  const completedCount = tasks.filter((t) => t.status === "completed").length;

  return (
    <div className="upload-drawer fixed bottom-5 right-5 z-40 w-96 max-w-[calc(100vw-2.5rem)] rounded-2xl glass-panel shadow-2xl border border-white/10 overflow-hidden transition-all duration-300">
      {/* Drawer Header */}
      <div 
        onClick={() => setIsMinimized(!isMinimized)}
        className="px-4 py-3 bg-neutral-900/80 border-b border-white/5 flex items-center justify-between cursor-pointer select-none"
      >
        <div className="flex items-center gap-2.5">
          <div className="w-6 h-6 rounded-lg bg-cyan-500/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400">
            <UploadCloud className="w-3.5 h-3.5" />
          </div>
          <div>
            <h4 className="text-xs font-semibold text-neutral-100 flex items-center gap-1.5">
              Vault Uploads
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-neutral-800 text-cyan-400 border border-white/5">
                {activeCount > 0 ? `${activeCount} in progress` : "All finished"}
              </span>
            </h4>
          </div>
        </div>

        <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
          {completedCount > 0 && activeCount === 0 && (
            <button
              onClick={onClearCompleted}
              className="text-[10px] text-neutral-400 hover:text-neutral-200 px-2 py-0.5 rounded bg-white/5"
            >
              Clear
            </button>
          )}
          <button
            onClick={() => setIsMinimized(!isMinimized)}
            aria-label={isMinimized ? "Expand uploads" : "Minimize uploads"}
            aria-expanded={!isMinimized}
            className="min-w-11 min-h-11 flex items-center justify-center text-neutral-400 hover:text-white rounded"
          >
            {isMinimized ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Drawer Body (Items List) */}
      {!isMinimized && (
        <div className="max-h-72 overflow-y-auto divide-y divide-white/5 p-2 space-y-1">
          {tasks.map((task) => (
            <div key={task.id} className="p-2.5 rounded-xl bg-neutral-900/30 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-neutral-200 truncate flex-1" title={task.name}>
                  {task.name}
                </span>
                <span className="text-[11px] font-mono text-neutral-400 shrink-0">
                  {task.progress}%
                </span>
                {task.status !== "completed" && (
                  <button
                    onClick={() => onCancelTask(task.id)}
                    className="text-neutral-500 hover:text-rose-400 p-0.5 transition-colors"
                    title="Cancel upload"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Progress Bar */}
              <div className="w-full bg-neutral-800/80 rounded-full h-1 overflow-hidden">
                <div
                  className={`h-1 rounded-full transition-all duration-300 ${
                    task.status === "failed"
                      ? "bg-rose-500"
                      : task.status === "completed"
                      ? "bg-emerald-400"
                      : "bg-gradient-to-r from-cyan-400 to-emerald-400"
                  }`}
                  style={{ width: `${task.progress}%` }}
                />
              </div>

              {/* Status Note */}
              <div className="flex items-center justify-between text-[10px] text-neutral-400">
                <span className="flex items-center gap-1">
                  {task.status === "completed" && <CheckCircle2 className="w-3 h-3 text-emerald-400" />}
                  {task.status === "failed" && <AlertCircle className="w-3 h-3 text-rose-400" />}
                  {task.status === "uploading" && <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-pulse"></span>}
                  {task.status === "completed"
                    ? "Stored successfully"
                    : task.status === "failed"
                    ? (task.error || "Upload failed")
                    : task.status === "queued" ? "Queued" : "Uploading to NAS backend..."}
                </span>
                <span>{formatBytes(task.size)}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
