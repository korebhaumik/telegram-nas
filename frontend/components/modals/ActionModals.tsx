"use client";

import React, { useState, useRef } from "react";
import { useDialog } from "@/hooks/useDialog";
import { X } from "lucide-react";
import { FileNode } from "@/lib/types";

function Frame({ title, loading, onClose, children }: { title: string; loading: boolean; onClose: () => void; children: React.ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useDialog(panel, () => { if (!loading) onClose(); });
  return <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
    <div className="fixed inset-0" onClick={() => { if (!loading) onClose(); }} />
    <div ref={panel} role="dialog" aria-modal="true" aria-label={title} className="modal-panel relative w-full max-w-sm rounded-2xl glass-panel border border-white/10 p-5 shadow-2xl">
      <div className="flex justify-between items-center mb-4"><h3 className="text-sm font-semibold">{title}</h3>
        <button disabled={loading} onClick={onClose} aria-label="Close"><X className="w-4 h-4" /></button>
      </div>{children}
    </div>
  </div>;
}

function NameForm({ title, initialName = "", onClose, onSubmit }: { title: string; initialName?: string; onClose: () => void; onSubmit: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initialName);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = name.trim();
    if (!value || loading || (initialName && value === initialName)) return;
    if ([".", ".."].includes(value) || /[\/\\\x00-\x1f\x7f]/.test(value)) { setError("Use a single valid name without slashes or control characters"); return; }
    setLoading(true); setError(null);
    try { await onSubmit(value); onClose(); }
    catch (exc) { setError(exc instanceof Error ? exc.message : "Operation failed"); }
    finally { setLoading(false); }
  };
  return <Frame title={title} loading={loading} onClose={onClose}>
    <form onSubmit={submit} className="space-y-4">
      <input value={name} onChange={event => setName(event.target.value)} maxLength={255} autoFocus aria-label="Name"
        className="w-full px-3 py-2 text-xs rounded-xl bg-neutral-900 border border-white/10" />
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      <div className="flex justify-end gap-3 text-xs">
        <button type="button" disabled={loading} onClick={onClose}>Cancel</button>
        <button disabled={loading || !name.trim() || (Boolean(initialName) && name.trim() === initialName)} className="px-4 py-2 rounded-xl bg-cyan-400 text-black">{loading ? "Saving…" : "Save"}</button>
      </div>
    </form>
  </Frame>;
}

interface NewFolderModalProps { isOpen: boolean; onClose: () => void; onCreate: (name: string) => Promise<void> }
export function NewFolderModal({ isOpen, onClose, onCreate }: NewFolderModalProps) {
  return isOpen ? <NameForm title="Create New Folder" onClose={onClose} onSubmit={onCreate} /> : null;
}

interface RenameModalProps { isOpen: boolean; item: FileNode | null; onClose: () => void; onRename: (id: number, name: string) => Promise<void> }
export function RenameModal({ isOpen, item, onClose, onRename }: RenameModalProps) {
  return isOpen && item ? <NameForm key={item.id} title="Rename Item" initialName={item.name} onClose={onClose} onSubmit={name => onRename(item.id, name)} /> : null;
}

interface DeleteConfirmModalProps { isOpen: boolean; item: FileNode | null; permanent: boolean; onClose: () => void; onConfirm: (item: FileNode, permanent: boolean) => Promise<void> }
export function DeleteConfirmModal(props: DeleteConfirmModalProps) {
  return props.isOpen && props.item ? <DeleteForm key={props.item.id} {...props} item={props.item} /> : null;
}

function DeleteForm({ item, permanent, onClose, onConfirm }: DeleteConfirmModalProps & { item: FileNode }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    if (loading) return;
    setLoading(true);
    try { await onConfirm(item, permanent); onClose(); }
    catch (exc) { setError(exc instanceof Error ? exc.message : "Deletion failed"); }
    finally { setLoading(false); }
  };
  return <Frame title={permanent ? "Permanently Remove Item?" : "Move to Trash?"} loading={loading} onClose={onClose}>
    <p className="text-sm truncate mb-3" title={item.name}>{item.name}</p>
    <p className="text-xs text-neutral-400 mb-5">{permanent
      ? "This removes the item from your vault. Unshared chunks are queued for cleanup, but Telegram may retain older messages. This action cannot be undone."
      : "You can restore this item from Trash later."}</p>
    {error && <p role="alert" className="text-xs text-rose-300 mb-3">{error}</p>}
    <div className="flex justify-end gap-3 text-xs"><button disabled={loading} onClick={onClose}>Cancel</button>
      <button disabled={loading} onClick={() => void confirm()} className="px-4 py-2 rounded-xl bg-rose-600">{loading ? "Removing…" : permanent ? "Remove permanently" : "Move to Trash"}</button>
    </div>
  </Frame>;
}
