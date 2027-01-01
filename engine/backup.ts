/**
 * Backups hold the file tree and keys, not the content: that stays in Telegram. So a backup also reserves its
 * blobs, and cleanup spares them until the backup is forgotten. Both engines read each other's backups.
 */
import { randomBytes } from "node:crypto";
import type { Services } from "./app";
import type { Chunk } from "./chunks";
import { type Bytes, CHECK_ITERATIONS, fromHex, type Mode, NONCE_BYTES, open, parseSalt, seal, TAG_BYTES, type VaultKeys } from "./crypto";
import { mirrorSalt, type Store, storageIdentity, timestamp, type Vault, type VaultFile } from "./db";
import { messageOf, StartupError, VaultError } from "./errors";
import { log } from "./log";
import type { Settings } from "./settings";
import { checkName, cleanPath, describe, type Node } from "./tree";

const MAGIC = Buffer.from("TNAS2\0");
const MAX_BYTES = 19 * 1024 * 1024;

type ChunkItem = Omit<Chunk, "iv" | "tag"> & { iv: string; tag: string };
interface Reference {
  snapshot_id: string;
  tg_file_id: string;
  tg_message_id: number | null;
}
type NodeItem = Pick<Node, "id" | "parent_id" | "name" | "path" | "size"> & Partial<Pick<Node, "mime_type" | "sha256_hash" | "revision" | "original_path" | "trash_origin" | "created_at" | "updated_at">>
  & { is_directory: boolean; is_trash?: boolean; encrypted_cek?: string | null; cek_iv?: string | null; chunks?: ChunkItem[] };
interface Manifest {
  version: number | string;
  nodes: NodeItem[];
  storage_identity?: unknown;
  last_node_id?: number;
  retained_blobs?: Reference[];
  salt?: string;
}

const hex = (bytes: Bytes | null) => (bytes === null ? null : Buffer.from(bytes).toString("hex"));
const identityText = (value: unknown): string => {
  const { bot_id = null, channel_id = null } = (value ?? {}) as Record<string, unknown>;
  return JSON.stringify([bot_id, channel_id]);
};

// --- Writing -------------------------------------------------------------

/** Reads the tree and reserves its blobs in one transaction, so nothing can be deleted in between. */
function takeSnapshot({ store, tree, settings, keys }: Services, snapshot: string): Manifest {
  return store.transaction(() => {
    const nodes = tree.everything().map((node): NodeItem => ({
      ...describe(node), encrypted_cek: hex(node.encrypted_cek), cek_iv: hex(node.cek_iv), trash_origin: node.trash_origin,
      chunks: tree.chunks(node.id).map(({ chunk_index, tg_file_id, tg_message_id, plaintext_size, encrypted_size, sha256_hash, format_version, iv, tag }) => (
        { chunk_index, tg_file_id, tg_message_id, plaintext_size, encrypted_size, sha256_hash, format_version, iv: hex(iv)!, tag: hex(tag)! })),
    }));
    store.run("INSERT INTO backup_references (snapshot_id, tg_file_id, tg_message_id) SELECT ?, tg_file_id, max(tg_message_id) FROM file_chunks GROUP BY tg_file_id", snapshot);
    const manifest: Manifest = {
      version: 2, nodes, storage_identity: JSON.parse(storageIdentity(settings)), last_node_id: nodes.reduce((top, { id }) => Math.max(top, id), Number(store.metadata("last_node_id") ?? 0)),
      retained_blobs: store.all<Reference>("SELECT snapshot_id, tg_file_id, tg_message_id FROM backup_references"),
    };
    validate(manifest, keys); // A backup that can't be restored must not look like one that can.
    return manifest;
  });
}

function encode(manifest: Manifest, keys: VaultKeys): Bytes {
  const header = Buffer.from(JSON.stringify({ backup_iterations: CHECK_ITERATIONS, iterations: keys.iterations, mode: keys.mode, salt: keys.saltHex, version: 2 }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  const prefix = Buffer.concat([MAGIC, length, header]), iv = randomBytes(NONCE_BYTES);
  return Buffer.concat([prefix, iv, seal(keys.derive(CHECK_ITERATIONS), iv, Buffer.from(JSON.stringify(manifest)), prefix)]);
}

/** Releases what a backup reserved. Returns how many blobs that were. */
function release({ store, changes }: Services, snapshot: string): number {
  return store.transaction(() => {
    const blobs = store.all<Reference & { tg_message_id: number }>("SELECT * FROM backup_references WHERE snapshot_id = ?", snapshot);
    changes.queueCleanup(blobs);
    return store.run("DELETE FROM backup_references WHERE snapshot_id = ?", snapshot);
  });
}

export async function createBackup(services: Services): Promise<{ snapshot: string; fileId: string; messageId: number }> {
  const { store, telegram, keys } = services, snapshot = crypto.randomUUID().replaceAll("-", "");
  let payload: Bytes;
  try {
    payload = encode(takeSnapshot(services, snapshot), keys);
    if (payload.length > MAX_BYTES) throw new Error("Manifest exceeds hosted download limit; split-backup support is required");
  } catch (error) {
    release(services, snapshot); // Nothing was sent yet.
    throw error;
  }
  try {
    const read = async function* () {
      for (let at = 0; at < payload.length; at += 1024 * 1024) yield payload.subarray(at, at + 1024 * 1024);
    };
    const { fileId, messageId } = await telegram.send({ size: payload.length, read }, "nas_manifest.enc", "Encrypted NAS recovery manifest");
    store.insert("backup_references", { snapshot_id: snapshot, tg_file_id: fileId, tg_message_id: messageId });
    await telegram.pin(messageId).catch(() => log.warn("Backup uploaded but pinning failed; retain its file/message IDs"));
    return { snapshot, fileId, messageId };
  } catch (error) {
    log.warn(`Backup delivery/recording failed; snapshot ${snapshot} remains reserved. Inspect the channel before forgetting it.`);
    throw error;
  }
}

export function forgetBackup(services: Services, snapshot: string): number {
  const released = release(services, snapshot);
  if (!released) throw new VaultError("Snapshot not found", 404);
  return released;
}

// --- Reading -------------------------------------------------------------

/** Decrypts a backup, and returns the keys of the vault it came from. */
function decode(payload: Bytes, keys: VaultKeys): { manifest: Manifest; keys: VaultKeys } {
  const data = Buffer.from(payload);
  if (!data.subarray(0, MAGIC.length).equals(MAGIC)) {
    const manifest = JSON.parse(Buffer.from(keys.openSelfContained(data)).toString()) as Manifest;
    if (manifest.salt !== keys.saltHex) throw new Error("Legacy backup requires its original salt");
    return { manifest, keys };
  }
  if (data.length < MAGIC.length + 4) throw new Error("Truncated manifest");
  const start = MAGIC.length + 4, headerSize = data.readUInt32BE(MAGIC.length), at = start + headerSize;
  if (headerSize > 4096 || data.length < at + NONCE_BYTES + TAG_BYTES) throw new Error("Invalid manifest header");
  const header = JSON.parse(data.subarray(start, at).toString()) as { version: number; mode: Mode; iterations: number; backup_iterations: number; salt: string };
  if (header.version !== 2 || !["aes_256", "aes_128", "none"].includes(header.mode)) throw new Error("Unsupported manifest format");
  const within = (value: number, low: number) => Number.isInteger(value) && value >= low && value <= 10_000_000;
  if (!within(header.iterations, 1) || !within(header.backup_iterations, CHECK_ITERATIONS)) throw new Error("Invalid KDF parameters");
  const salt = parseSalt(header.salt);
  let plain: Bytes;
  try {
    plain = open(keys.derive(header.backup_iterations, 32, salt), data.subarray(at, at + NONCE_BYTES), data.subarray(at + NONCE_BYTES), data.subarray(0, at));
  } catch {
    throw new Error("The backup is damaged, or NAS_MASTER_PASSWORD is not the one it was made with");
  }
  return { manifest: JSON.parse(Buffer.from(plain).toString()) as Manifest, keys: keys.withParameters(salt, header.mode, header.iterations) };
}

/** Checks the whole tree before anything is replaced. Returns the nodes, folders before their contents. */
function validate(manifest: Manifest, keys: VaultKeys): NodeItem[] {
  const require = (condition: unknown, problem: string): void => {
    if (!condition) throw new Error(problem);
  };
  const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
  require([2, "1.0"].includes(manifest.version) && Array.isArray(manifest.nodes), "Unsupported manifest version");
  const { nodes } = manifest, byId = new Map(nodes.map((node) => [node.id, node]));
  require(byId.size === nodes.length && nodes.every(({ id }) => isCount(id) && id > 0), "Duplicate or invalid node ID");
  const highest = nodes.reduce((top, { id }) => Math.max(top, id), 0), last = manifest.last_node_id ?? highest;
  require(isCount(last) && last >= highest, "Invalid node ID high-water mark");

  const paths = new Set<string>(), depths = new Map<number, number>();
  for (const node of nodes) {
    const { path, name, size, is_directory: isFolder, chunks = [] } = node;
    require(typeof isFolder === "boolean" && isCount(size), "Invalid node type or size");
    if (path !== "/") checkName(name);
    require(cleanPath(path) === path && !paths.has(path), "Duplicate or noncanonical path");
    paths.add(path);
    if (path === "/") require(node.parent_id === null && isFolder && !node.is_trash, "Invalid Root");
    else {
      const parent = byId.get(node.parent_id!);
      require(parent?.is_directory, "Missing or non-directory parent");
      require(node.is_trash || (!parent!.is_trash && cleanPath(`${parent!.path}/${name}`) === path), "Parent/path mismatch");
    }
    const seen = new Set<number>();
    for (let current: NodeItem | undefined = node; current; current = byId.get(current.parent_id!)) {
      require(!seen.has(current.id), "Parent cycle");
      seen.add(current.id);
    }
    depths.set(node.id, seen.size);

    const ordered = chunks.toSorted((a, b) => a.chunk_index - b.chunk_index);
    require(ordered.every((chunk, index) => chunk.chunk_index === index) && ordered.reduce((sum, chunk) => sum + chunk.plaintext_size, 0) === size, "Incomplete chunk manifest");
    require(!isFolder || !chunks.length, "Directory contains chunks");
    if (typeof node.encrypted_cek === "string") {
      try {
        keys.unwrap(fromHex(node.encrypted_cek), fromHex(node.cek_iv!));
      } catch {
        throw new Error("The backup's file keys do not belong to this password");
      }
    }
    for (const { iv, tag, plaintext_size, encrypted_size, tg_file_id, tg_message_id } of chunks) {
      const isSound = fromHex(iv).length === NONCE_BYTES && fromHex(tag).length === TAG_BYTES && isCount(plaintext_size) && plaintext_size > 0 && isCount(encrypted_size);
      require(isSound && tg_file_id && (tg_message_id === null || Number.isSafeInteger(tg_message_id)), "Invalid chunk metadata");
    }
  }
  const references = manifest.retained_blobs ?? [], known = new Set(references.map(({ snapshot_id, tg_file_id }) => `${snapshot_id}\0${tg_file_id}`));
  require(known.size === references.length && references.every(({ snapshot_id, tg_file_id }) => snapshot_id.length <= 64 && tg_file_id.length <= 256), "Invalid retained backup reference");
  require(paths.has("/"), "Missing Root");
  return nodes.toSorted((a, b) => depths.get(a.id)! - depths.get(b.id)!);
}

/** ISO time to the stored form. Keeps microseconds, which JavaScript dates lack. */
function storedTime(iso: string | undefined): string {
  if (!iso) return timestamp();
  const match = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d{1,6})\d*)?(?:Z|\+00:00)?$/.exec(iso);
  if (match) return `${match[1]} ${match[2]}.${(match[3] ?? "").padEnd(6, "0")}`;
  const time = Date.parse(iso);
  if (Number.isNaN(time)) throw new Error("Invalid time in backup");
  return timestamp(time);
}

function insertNode(store: Store, item: NodeItem): void {
  const { id, parent_id, name, path, is_directory, size, chunks = [] } = item;
  store.insert("file_nodes", {
    id, parent_id, name, path, is_directory: Number(is_directory), size, chunks_count: chunks.length, mime_type: item.mime_type || (is_directory ? "inode/directory" : "application/octet-stream"),
    sha256_hash: item.sha256_hash ?? null, encrypted_cek: typeof item.encrypted_cek === "string" ? fromHex(item.encrypted_cek) : null, cek_iv: typeof item.cek_iv === "string" ? fromHex(item.cek_iv) : null,
    revision: item.revision ?? 0, original_path: item.original_path ?? null, trash_origin: item.trash_origin ?? null, is_trash: Number(item.is_trash ?? false),
    created_at: storedTime(item.created_at), updated_at: storedTime(item.updated_at),
  });
  for (const { chunk_index, tg_file_id, tg_message_id, plaintext_size, encrypted_size, iv, tag, sha256_hash, format_version = 1 } of chunks) {
    store.insert("file_chunks", { node_id: id, chunk_index, tg_file_id, tg_message_id, plaintext_size, encrypted_size, iv: fromHex(iv), tag: fromHex(tag), sha256_hash, format_version });
  }
}

export interface RestoreOptions {
  replace: boolean;
  allowLegacyPlaintext: boolean;
}

/** Replaces the tree with that of a backup, in one transaction. Content stays where it is, in Telegram. */
export function restoreBackup(settings: Settings, file: VaultFile, payload: Bytes, { replace, allowLegacyPlaintext }: RestoreOptions): void {
  const { telegram } = settings;
  const isLegacy = !Buffer.from(payload.subarray(0, MAGIC.length)).equals(MAGIC);
  if (isLegacy && payload.subarray(0, NONCE_BYTES).every((byte) => byte === 0) && !allowLegacyPlaintext) {
    throw new StartupError("Unauthenticated legacy backup rejected; explicit --allow-legacy-plaintext is required after independently saving the vault");
  }
  let decoded: ReturnType<typeof decode>, nodes: NodeItem[];
  try {
    decoded = decode(payload, file.keys);
    nodes = validate(decoded.manifest, decoded.keys);
  } catch (error) {
    throw new StartupError(`Backup refused: ${messageOf(error)}`);
  }
  const { manifest, keys } = decoded, hasContent = nodes.some(({ chunks }) => chunks?.length);
  const identity = storageIdentity(settings), own = identityText(JSON.parse(identity));
  const refuse = (condition: unknown, problem: string): void => {
    if (condition) throw new StartupError(problem);
  };
  refuse(hasContent && !telegram.mock && telegram.botId === null, "Configure the original Telegram bot token before restoring remote chunks");
  refuse(manifest.storage_identity != null && identityText(manifest.storage_identity) !== own, "Restore requires the original Telegram bot identity and storage channel");
  refuse(manifest.storage_identity == null && hasContent && !telegram.mock && !telegram.identityConfirmed, "Verify the legacy backup's original bot/channel and set CONFIRM_LEGACY_STORAGE_IDENTITY=true");
  refuse(settings.salt && !parseSalt(settings.salt).equals(keys.salt), "Configured salt conflicts with backup; clear NAS_ENCRYPTION_SALT before restore");
  refuse(keys.mode !== file.keys.mode || keys.iterations !== file.keys.iterations,
    `Before restore set ENCRYPTION_MODE=${keys.mode} and PBKDF2_ITERATIONS=${keys.iterations} to match this authenticated backup`);

  const { store }: Vault = file.initialize({ validate: !replace });
  store.transaction(() => {
    refuse(!replace && store.get("SELECT 1 FROM file_nodes WHERE path NOT IN ('/', '/Inbox') OR is_directory = 0"), "Vault is not empty. Use explicit replace mode after saving a backup");
    refuse(store.get("SELECT 1 FROM upload_jobs WHERE status <> 'complete'"), "Pending uploads exist; restore must run with the server stopped");
    const bound = store.metadata("storage_identity");
    const sameStorage = bound !== null ? identityText(JSON.parse(bound)) === own : telegram.mock || telegram.identityConfirmed;
    const references = [...(sameStorage ? store.all<Reference>("SELECT * FROM backup_references") : []), ...(manifest.retained_blobs ?? [])];
    const highest = store.get<{ id: number | null }>("SELECT max(id) AS id FROM file_nodes")!.id ?? 0;
    const last = nodes.reduce((top, { id }) => Math.max(top, id), Math.max(highest, manifest.last_node_id ?? 0, Number(store.metadata("last_node_id") ?? 0)));

    if (!sameStorage) store.run("DELETE FROM remote_cleanup"); // Those messages are in another channel.
    for (const table of ["file_chunks", "sync_entries", "upload_jobs", "backup_references", "read_leases", "file_nodes"]) store.run(`DELETE FROM ${table}`);
    for (const node of nodes) insertNode(store, node);
    for (const { snapshot_id, tg_file_id, tg_message_id } of references) {
      store.run("INSERT INTO backup_references (snapshot_id, tg_file_id, tg_message_id) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET tg_message_id = excluded.tg_message_id", snapshot_id, tg_file_id, tg_message_id);
    }
    const facts = { encryption_salt: keys.saltHex, crypto_parameters: keys.parameters, key_check: keys.makeCheck(), storage_identity: identity, last_node_id: String(last) };
    for (const [key, value] of Object.entries(facts)) store.setMetadata(key, value);
  });
  try {
    mirrorSalt(settings.vaultDir, keys.salt);
  } catch {
    log.warn("Restored, but the salt file could not be updated; the copy in the database is the one that counts");
  }
}
