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
    <div ref={panel} role="dialog" aria-modal="true" aria-label={title} className="modal-panel relative w-full max-w-sm rounded-3xl border border-[#a3efd01f] bg-[#101b20] p-6 shadow-[0_24px_70px_#000a]">
      <div className="flex justify-between items-center -mt-2 -mr-2 mb-3"><h3 className="text-base font-semibold tracking-tight text-white">{title}</h3>
        <button disabled={loading} onClick={onClose} aria-label="Close" className="grid place-items-center w-11 h-11 rounded-xl text-neutral-400 hover:text-white hover:bg-white/5 transition-colors"><X className="w-4 h-4" /></button>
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
        placeholder="Name"
        className="w-full px-3.5 py-2.5 text-sm rounded-xl bg-[#0b1417] border border-white/10 text-white placeholder:text-neutral-600 outline-none focus:border-cyan-400/60 focus:ring-4 focus:ring-cyan-400/10 transition" />
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      <div className="flex justify-end gap-2.5">
        <button type="button" disabled={loading} onClick={onClose} className="secondary-button">Cancel</button>
        <button disabled={loading || !name.trim() || (Boolean(initialName) && name.trim() === initialName)} className="primary-button min-w-24 disabled:opacity-40 disabled:hover:translate-y-0">{loading ? "Saving…" : "Save"}</button>
      </div>
    </form>
  </Frame>;
}

interface NewFolderModalProps { isOpen: boolean; onClose: () => void; onCreate: (name: string) => Promise<void> }
export function NewFolderModal({ isOpen, onClose, onCreate }: NewFolderModalProps) {
  return isOpen ? <NameForm title="New folder" onClose={onClose} onSubmit={onCreate} /> : null;
}

interface RenameModalProps { isOpen: boolean; item: FileNode | null; onClose: () => void; onRename: (id: number, name: string) => Promise<void> }
export function RenameModal({ isOpen, item, onClose, onRename }: RenameModalProps) {
  return isOpen && item ? <NameForm key={item.id} title="Rename" initialName={item.name} onClose={onClose} onSubmit={name => onRename(item.id, name)} /> : null;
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
  return <Frame title={permanent ? "Delete forever?" : "Move to Trash?"} loading={loading} onClose={onClose}>
    <p className="text-sm font-medium text-neutral-100 truncate mb-2 px-3 py-2.5 rounded-xl bg-[#0b1417] border border-white/5" title={item.name}>{item.name}</p>
    <p className="text-xs leading-relaxed text-neutral-400 mb-5">{permanent
      ? "This removes the item from your vault. Unshared chunks are queued for cleanup, but Telegram may retain older messages. This action cannot be undone."
      : "You can restore this item from Trash later."}</p>
    {error && <p role="alert" className="text-xs text-rose-300 mb-3">{error}</p>}
    <div className="flex justify-end gap-2.5"><button disabled={loading} onClick={onClose} className="secondary-button">Cancel</button>
      <button disabled={loading} onClick={() => void confirm()} className="primary-button !bg-rose-400 !text-[#2a0d12] hover:!bg-rose-300 !shadow-none">{loading ? "Removing…" : permanent ? "Remove permanently" : "Move to Trash"}</button>
    </div>
  </Frame>;
}
