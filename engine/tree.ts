/** Names, paths and lookups in the file tree. Everything here only reads; changes.ts holds the writes. */
import type { Chunk } from "./chunks";
import type { Bytes } from "./crypto";
import type { Store } from "./db";
import { VaultError } from "./errors";

export interface Node {
  id: number;
  parent_id: number | null;
  name: string;
  path: string;
  is_directory: number;
  size: number;
  mime_type: string;
  sha256_hash: string | null;
  encrypted_cek: Bytes | null;
  cek_iv: Bytes | null;
  revision: number;
  original_path: string | null;
  trash_origin: string | null;
  is_trash: number;
  created_at: string;
  updated_at: string;
  chunks: number;
}

/** Lengths count characters, as Python does. JavaScript's `length` counts an emoji twice. */
const characters = (text: string): number => {
  let count = 0;
  for (const _ of text) count++;
  return count;
};

export function checkName(name: string): string {
  if (!name || name === "." || name === ".." || characters(name) > 255 || /[/\\\u0000-\u001f\u007f]/.test(name) || !name.isWellFormed()) {
    throw new VaultError("Invalid file or directory name", 400);
  }
  return name;
}

/** Tidies slashes and checks every name. Unicode is kept as given: two spellings are two files. */
export function cleanPath(path: string): string {
  const clean = `/${path.split("/").filter(Boolean).map(checkName).join("/")}`;
  if (characters(clean) > 1024) throw new VaultError("Path is too long", 400);
  return clean;
}

/** A path that users may name. The trash keeps its files under a reserved folder. */
export function publicPath(path: string): string {
  const clean = cleanPath(path);
  if (clean === "/.trash" || clean.startsWith("/.trash/")) throw new VaultError("Reserved path", 400);
  return clean;
}

export function splitPath(path: string): { parent: string; name: string } {
  const at = path.lastIndexOf("/");
  return { parent: path.slice(0, at) || "/", name: path.slice(at + 1) };
}

const METADATA_FILES = new Set([".DS_Store", ".localized", "Thumbs.db", "desktop.ini"]);
export const isMetadataFile = (name: string): boolean => name.startsWith("._") || METADATA_FILES.has(name);

const isoTime = (stored: string): string => `${stored.replace(" ", "T").replace(/\.0+$/, "")}+00:00`;
export const timeOf = (stored: string): number => Date.parse(isoTime(stored).replace(/(\.\d{3})\d+/, "$1"));

/** What the API shows of a node. */
export function describe(node: Node) {
  return {
    id: node.id, parent_id: node.parent_id, name: node.name, path: node.path, is_directory: Boolean(node.is_directory), size: node.size, mime_type: node.mime_type,
    sha256_hash: node.sha256_hash, is_trash: Boolean(node.is_trash), revision: node.revision, original_path: node.original_path,
    created_at: isoTime(node.created_at), updated_at: isoTime(node.updated_at), chunks_count: node.chunks,
  };
}

const NODES = "SELECT n.*, (SELECT count(*) FROM file_chunks c WHERE c.node_id = n.id) AS chunks FROM file_nodes n";
/** SQLite compares names byte by byte in UTF-8, which is character code order, as in Python. */
const FOLDERS_FIRST = "ORDER BY n.is_directory DESC, n.name, n.id";

export class Tree {
  constructor(protected readonly store: Store) {}

  byId(id: number): Node | null {
    return this.store.get<Node>(`${NODES} WHERE n.id = ?`, id);
  }

  byPath(path: string): Node | null {
    return this.store.get<Node>(`${NODES} WHERE n.path = ?`, cleanPath(path));
  }

  /** Every node there is, for audits and backups. */
  everything(): Node[] {
    return this.store.all<Node>(`${NODES} ORDER BY n.id`);
  }

  chunks(nodeId: number): Chunk[] {
    return this.store.all<Chunk>("SELECT * FROM file_chunks WHERE node_id = ? ORDER BY chunk_index", nodeId);
  }

  /** The folder itself, if it and everything above it is in place. */
  requireFolder(node: Node | null): Node {
    if (!node) throw new VaultError("Directory not found", 404);
    if (!node.is_directory) throw new VaultError("Parent is not a directory", 400);
    if (node.is_trash) throw new VaultError("Directory is in trash");
    const seen = new Set<number>();
    for (let current = node; current.parent_id !== null; ) {
      if (seen.has(current.id)) throw new VaultError("Filesystem parent cycle");
      seen.add(current.id);
      const parent = this.byId(current.parent_id);
      if (!parent) throw new VaultError("Missing ancestor directory");
      if (parent.is_trash || !parent.is_directory) throw new VaultError("Ancestor is deleted or not a directory");
      current = parent;
    }
    return node;
  }

  list(folder: Node): Node[] {
    return this.store.all<Node>(`${NODES} WHERE n.parent_id = ? AND n.is_trash = 0 ${FOLDERS_FIRST}`, folder.id);
  }

  /** The items that were deleted themselves, not those that went along with their folder. */
  trash(): Node[] {
    return this.store.all<Node>(`${NODES} LEFT JOIN file_nodes p ON p.id = n.parent_id AND p.is_trash = 1
      WHERE n.is_trash = 1 AND (p.id IS NULL OR p.trash_origin IS NOT n.trash_origin) ${FOLDERS_FIRST}`);
  }

  /** Everything directly inside, trashed or not. */
  children(folder: Node): Node[] {
    return this.store.all<Node>(`${NODES} WHERE n.parent_id = ? ORDER BY n.id`, folder.id);
  }

  /** The node and everything below it, each folder before its contents. */
  subtree(node: Node): Node[] {
    const nodes = [node], seen = new Set([node.id]);
    for (const folder of nodes) {
      if (!folder.is_directory) continue;
      for (const child of this.children(folder)) {
        if (seen.has(child.id)) throw new VaultError("Filesystem parent cycle");
        seen.add(child.id);
        nodes.push(child);
      }
    }
    return nodes;
  }

  breadcrumbs(node: Node): { id: number; name: string; path: string }[] {
    const trail = [], seen = new Set<number>();
    for (let current: Node | null = node; current; current = current.parent_id === null ? null : this.byId(current.parent_id)) {
      if (seen.has(current.id)) throw new VaultError("Filesystem parent cycle");
      seen.add(current.id);
      trail.unshift({ id: current.id, name: current.name || "Root", path: current.path });
    }
    return trail;
  }

  /** Part of a name, taken literally. */
  search(query: string, trashed: boolean): Node[] {
    const pattern = `%${query.trim().replace(/[\\%_]/g, "\\$&")}%`;
    return this.store.all<Node>(`${NODES} WHERE lower(n.name) LIKE lower(?) ESCAPE '\\' AND n.is_trash = ? AND n.path <> '/' ${FOLDERS_FIRST}`, pattern, Number(trashed));
  }

  stats() {
    return this.store.get<Record<string, number>>(`SELECT
      (SELECT count(*) FROM file_nodes WHERE is_directory = 0 AND is_trash = 0) AS total_files,
      (SELECT count(*) FROM file_nodes WHERE is_directory = 1 AND is_trash = 0 AND path <> '/') AS total_directories,
      (SELECT coalesce(sum(size), 0) FROM file_nodes WHERE is_directory = 0 AND is_trash = 0) AS total_bytes,
      (SELECT count(*) FROM file_chunks) AS total_chunks,
      (SELECT count(*) FROM file_nodes WHERE is_trash = 1) AS trash_items,
      (SELECT count(*) FROM remote_cleanup) AS pending_remote_cleanup`)!;
  }

  /** Chunks from before the 20 MB limit. Hosted Telegram no longer serves them, so the cache may hold the only copy. */
  oversizedChunks(): number {
    return this.store.get<{ count: number }>("SELECT count(*) AS count FROM file_chunks WHERE encrypted_size > 20000000")!.count;
  }
}
