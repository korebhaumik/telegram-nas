"use client";

import React, { useState, useEffect } from "react";
import { FolderPlus, Edit3, Trash2, X, AlertTriangle } from "lucide-react";
import { FileNode } from "@/lib/types";

interface NewFolderModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreate: (folderName: string) => Promise<void>;
}

export function NewFolderModal({ isOpen, onClose, onCreate }: NewFolderModalProps) {
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (isOpen) setName("");
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || loading) return;
    setLoading(true);
    try {
      await onCreate(name.trim());
      onClose();
    } catch (err: any) {
      alert(err.message || "Failed to create folder");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-in fade-in duration-200">
      <div className="fixed inset-0" onClick={onClose} />
      <div className="relative w-full max-w-sm rounded-2xl glass-panel border border-white/10 p-5 shadow-2xl z-10 animate-in zoom-in-95 duration-200">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <FolderPlus className="w-4 h-4 text-cyan-400" />
            <span>Create New Folder</span>
          </div>
          <button onClick={onClose} className="text-neutral-400 hover:text-white p-1 rounded">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-[11px] font-medium text-neutral-400 mb-1.5">
              Folder Name
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Work Documents"
              autoFocus
              className="w-full px-3 py-2 text-xs rounded-xl bg-neutral-900/80 border border-white/10 text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-cyan-500/50 focus:ring-1 focus:ring-cyan-500/50"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-neutral-400 hover:text-neutral-200 hover:bg-white/5 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading || !name.trim()}
              className="px-4 py-1.5 rounded-xl text-xs font-medium text-black bg-gradient-to-r from-cyan-400 to-emerald-400 hover:from-cyan-300 hover:to-emerald-300 disabled:opacity-50 transition-all shadow-md"
            >
              {loading ? "Creating..." : "Create"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface RenameModalProps {
  isOpen: boolean;
  item: FileNode | null;
  onClose: () => void;
  onRename: (nodeId: number, newName: string) => Promise<void>;
}

export function RenameModal({ isOpen, item, onClose, onRename }: RenameModalProps) {
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (item) setName(item.name);
  }, [item]);

  if (!isOpen || !item) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || name === item.name || loading) return;
    setLoading(true);
    try {
      await onRename(item.id, name.trim());
      onClose();
    } catch (err: any) {
      alert(err.message || "Failed to rename");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-in fade-in duration-200">
      <div className="fixed inset-0" onClick={onClose} />
      <div className="relative w-full max-w-sm rounded-2xl glass-panel border border-white/10 p-5 shadow-2xl z-10 animate-in zoom-in-95 duration-200">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <Edit3 className="w-4 h-4 text-amber-400" />
            <span>Rename Item</span>
          </div>
          <button onClick={onClose} className="text-neutral-400 hover:text-white p-1 rounded">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-[11px] font-medium text-neutral-400 mb-1.5">
              New Name
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              className="w-full px-3 py-2 text-xs rounded-xl bg-neutral-900/80 border border-white/10 text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-amber-500/50 focus:ring-1 focus:ring-amber-500/50"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-neutral-400 hover:text-neutral-200 hover:bg-white/5 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading || !name.trim() || name === item.name}
              className="px-4 py-1.5 rounded-xl text-xs font-medium text-black bg-amber-400 hover:bg-amber-300 disabled:opacity-50 transition-all shadow-md"
            >
              {loading ? "Renaming..." : "Save"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface DeleteConfirmModalProps {
  isOpen: boolean;
  item: FileNode | null;
  permanent: boolean;
  onClose: () => void;
  onConfirm: (item: FileNode, permanent: boolean) => Promise<void>;
}

export function DeleteConfirmModal({
  isOpen,
  item,
  permanent,
  onClose,
  onConfirm,
}: DeleteConfirmModalProps) {
  const [loading, setLoading] = useState(false);

  if (!isOpen || !item) return null;

  const handleConfirm = async () => {
    if (loading) return;
    setLoading(true);
    try {
      await onConfirm(item, permanent);
      onClose();
    } catch (err: any) {
      alert(err.message || "Failed to delete item");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-in fade-in duration-200">
      <div className="fixed inset-0" onClick={onClose} />
      <div className="relative w-full max-w-sm rounded-2xl glass-panel border border-white/10 p-5 shadow-2xl z-10 animate-in zoom-in-95 duration-200">
        <div className="flex items-center gap-3 mb-3">
          <div className="w-10 h-10 rounded-xl bg-rose-500/10 border border-rose-500/20 flex items-center justify-center text-rose-400 shrink-0">
            <Trash2 className="w-5 h-5" />
          </div>
          <div>
            <h4 className="text-sm font-semibold text-white">
              {permanent ? "Permanently Purge File?" : "Move to Trash?"}
            </h4>
            <p className="text-[11px] text-neutral-400 truncate max-w-[200px]" title={item.name}>
              {item.name}
            </p>
          </div>
        </div>

        <p className="text-xs text-neutral-400 mb-5 leading-relaxed">
          {permanent
            ? "This will delete the file record and permanently purge all encrypted chunks from Telegram. This action CANNOT be undone."
            : "The file will be moved to the Trash bin. You can restore it later or permanently delete it."}
        </p>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-xl text-xs font-medium text-neutral-400 hover:text-neutral-200 hover:bg-white/5 transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={loading}
            className="px-4 py-1.5 rounded-xl text-xs font-medium text-white bg-rose-600 hover:bg-rose-500 disabled:opacity-50 transition-all shadow-md shadow-rose-900/30"
          >
            {loading ? "Deleting..." : permanent ? "Purge Forever" : "Move to Trash"}
          </button>
        </div>
      </div>
    </div>
  );
}
