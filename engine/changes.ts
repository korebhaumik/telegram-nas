/** Changes to the file tree. Each is one transaction, and blobs are only ever queued for deletion. */
import type { Chunk } from "./chunks";
import { timestamp } from "./db";
import { VaultError } from "./errors";
import { checkName, cleanPath, type Node, publicPath, splitPath, Tree } from "./tree";

type Blob = Pick<Chunk, "tg_file_id" | "tg_message_id">;

/** `path` with its leading `from` replaced. */
const rebase = (path: string, from: string, to: string) => to + path.slice(from.length);

export class Changes extends Tree {
  /** Creates a folder and whatever is missing above it. Must run inside a transaction. */
  ensureFolder(path: string): Node {
    let folder = this.requireFolder(this.byPath("/"));
    let current = "";
    for (const name of publicPath(path).split("/").filter(Boolean)) {
      current += `/${name}`;
      const found = this.byPath(current);
      if (found) folder = this.requireFolder(found);
      else {
        this.insertNode({ parent_id: folder.id, name, path: current, is_directory: 1, mime_type: "inode/directory" });
        folder = this.byPath(current)!;
      }
    }
    return folder;
  }

  createFolder(path: string): Node {
    return this.store.transaction(() => this.ensureFolder(path));
  }

  insertNode(values: Partial<Omit<Node, "chunks">> & Pick<Node, "parent_id" | "name" | "path">, chunks = 0): number {
    const id = this.store.nextNodeId(), now = timestamp();
    this.store.insert("file_nodes", {
      is_directory: 0, size: 0, mime_type: "application/octet-stream", sha256_hash: null, encrypted_cek: null, cek_iv: null, original_path: null, trash_origin: null,
      ...values, id, revision: 0, is_trash: 0, chunks_count: chunks, created_at: now, updated_at: now,
    });
    return id;
  }

  insertChunk(nodeId: number, chunk: Chunk): void {
    const { chunk_index, tg_file_id, tg_message_id, plaintext_size, encrypted_size, iv, tag, sha256_hash, format_version } = chunk;
    this.store.insert("file_chunks", { node_id: nodeId, chunk_index, tg_file_id, tg_message_id, plaintext_size, encrypted_size, iv, tag, sha256_hash, format_version });
  }

  /** Cleanup deletes these later, unless something still needs them by then. */
  queueCleanup(blobs: Blob[]): void {
    for (const { tg_file_id, tg_message_id } of blobs) {
      if (tg_file_id) this.store.run("INSERT INTO remote_cleanup (tg_file_id, tg_message_id, attempts) VALUES (?, ?, 0) ON CONFLICT DO NOTHING", tg_file_id, tg_message_id);
    }
  }

  private purge(nodes: Node[]): void {
    for (const node of nodes.toReversed()) { // Contents before their folder.
      this.queueCleanup(this.chunks(node.id));
      this.store.run("DELETE FROM file_chunks WHERE node_id = ?", node.id);
      this.store.run("DELETE FROM file_nodes WHERE id = ?", node.id);
    }
  }

  /** Moves an item to the trash, or deletes it for good. */
  remove(id: number, permanent: boolean): void {
    this.store.transaction(() => {
      const node = this.byId(id);
      if (!node) throw new VaultError("Item not found", 404);
      if (node.path === "/") throw new VaultError("Root cannot be deleted", 403);
      const nodes = this.subtree(node);
      if (permanent) return this.purge(nodes);
      if (node.is_trash) return;
      const batch = crypto.randomUUID().replaceAll("-", "");
      for (const item of nodes) {
        if (item.is_trash) continue; // Deleted earlier, so it is restored separately.
        this.store.run("UPDATE file_nodes SET original_path = path, path = ?, trash_origin = ?, is_trash = 1, revision = revision + 1, updated_at = ? WHERE id = ?",
          rebase(item.path, node.path, `/.trash/${batch}`), batch, timestamp(), item.id);
      }
    });
  }

  restore(id: number): void {
    this.store.transaction(() => {
      const node = this.byId(id);
      if (!node) throw new VaultError("Item not found", 404);
      if (!node.is_trash) return;
      this.requireFolder(node.parent_id === null ? null : this.byId(node.parent_id));
      const nodes = this.subtree(node).filter((item) => item.is_trash && item.trash_origin === node.trash_origin);
      for (const item of nodes) {
        const target = publicPath(item.original_path ?? item.path), owner = this.byPath(target);
        if (owner && owner.id !== item.id) throw new VaultError(`Restore destination already exists: ${target}`);
      }
      for (const item of nodes) {
        this.store.run("UPDATE file_nodes SET path = coalesce(original_path, path), original_path = NULL, trash_origin = NULL, is_trash = 0, revision = revision + 1, updated_at = ? WHERE id = ?", timestamp(), item.id);
      }
    });
  }

  rename(id: number, name: string): Node {
    const node = this.byId(id);
    if (!node || node.parent_id === null) throw new VaultError("Cannot rename item", 400);
    return this.relocate(id, node.parent_id, name);
  }

  move(id: number, folderId: number): Node {
    const node = this.byId(id);
    if (!node) throw new VaultError("Item not found", 404);
    return this.relocate(id, folderId, node.name);
  }

  relocate(id: number, folderId: number, name: string, { overwrite = false } = {}): Node {
    return this.store.transaction(() => {
      const node = this.byId(id), folder = this.byId(folderId);
      if (!node) throw new VaultError("Item not found", 404);
      if (node.path === "/" || node.is_trash) throw new VaultError("Cannot move Root or a trashed item", 403);
      checkName(name);
      this.requireFolder(folder);
      const nodes = this.subtree(node);
      if (nodes.some((item) => item.id === folderId)) throw new VaultError("Cannot move a directory into itself or a descendant", 400);
      const from = node.path, to = publicPath(`${folder!.path}/${name}`);
      if (from === to) return node;
      this.clearTarget(to, node, overwrite, 400);
      for (const item of nodes) {
        // A trashed item keeps its place in the trash, but goes back to where its folder is now.
        const path = item.is_trash ? item.path : cleanPath(rebase(item.path, from, to));
        const original = item.original_path && (item.original_path === from || item.original_path.startsWith(`${from}/`)) ? rebase(item.original_path, from, to) : item.original_path;
        this.store.run("UPDATE file_nodes SET path = ?, original_path = ?, revision = revision + 1, updated_at = ? WHERE id = ?", path, original, timestamp(), item.id);
      }
      this.store.run("UPDATE file_nodes SET parent_id = ?, name = ? WHERE id = ?", folderId, name, id);
      return this.byId(id)!;
    });
  }

  private clearTarget(path: string, source: Node, overwrite: boolean, status: number): void {
    const target = this.byPath(path);
    if (!target) return;
    if (!overwrite) throw new VaultError("Destination already exists");
    const replaced = this.subtree(target);
    if (replaced.some((item) => item.id === source.id)) throw new VaultError("Destination is an ancestor", status);
    this.purge(replaced);
  }

  /** Copies share the blobs of their source. Cleanup only deletes a blob once no file uses it. */
  copy(id: number, destination: string, { deep = true } = {}): Node {
    return this.store.transaction(() => {
      const source = this.byId(id), target = publicPath(destination), { parent, name } = splitPath(target);
      if (!source || source.is_trash) throw new VaultError("Source not found", 404);
      const folder = this.requireFolder(this.byPath(parent)), nodes = this.subtree(source);
      if (target === source.path || nodes.some((item) => item.id === folder.id)) throw new VaultError("Cannot copy an item onto itself or its descendants", 403);
      this.clearTarget(target, source, true, 403);
      const copies = new Map<number, number>();
      for (const item of nodes) {
        const isSource = item.id === source.id, parentId = isSource ? folder.id : copies.get(item.parent_id!);
        if (item.is_trash || parentId === undefined || (!isSource && !deep)) continue;
        const chunks = this.chunks(item.id);
        const { is_directory, size, mime_type, sha256_hash, encrypted_cek, cek_iv } = item;
        const copy = this.insertNode({
          parent_id: parentId, name: isSource ? name : item.name, path: cleanPath(rebase(item.path, source.path, target)), is_directory, size, mime_type, sha256_hash, encrypted_cek, cek_iv,
        }, chunks.length);
        copies.set(item.id, copy);
        for (const chunk of chunks) this.insertChunk(copy, chunk);
      }
      return this.byId(copies.get(id)!)!;
    });
  }

  setModified(id: number, at: number): void {
    this.store.run("UPDATE file_nodes SET updated_at = ? WHERE id = ?", timestamp(at), id);
  }
}
