/**
 * The only way content enters the vault. Every upload is a durable job: its blobs are recorded as soon as
 * Telegram accepts them, and the file changes in one transaction at the very end. Until then the old version
 * stays, and a crash leaves enough behind to clean up.
 */
import { createHash, type Hash, randomBytes } from "node:crypto";
import type { Cache } from "./cache";
import type { Changes } from "./changes";
import { type Chunk, sealedSize, sealSegment, SEGMENT_BYTES, SEGMENTED, segmentCount, segmentSpan, SINGLE } from "./chunks";
import { type Bytes, NONCE_BYTES, TAG_BYTES, type VaultKeys } from "./crypto";
import { type Store, timestamp } from "./db";
import { VaultError } from "./errors";
import type { Source } from "./spool";
import type { Telegram } from "./telegram";
import { checkName, type Node, publicPath, splitPath } from "./tree";

/** The version an upload may replace; null if the name has to be free. */
export type Expected = { id: number; revision: number } | null;

interface Job {
  id: string;
  target_path: string;
  expected_parent_id: number | null;
  expected_node_id: number | null;
  expected_revision: number | null;
  encrypted_cek: Bytes;
  cek_iv: Bytes;
  mime_type: string;
  status: string;
  manifest: string;
}

/** A chunk as the job's manifest records it: the same fields, with bytes in hexadecimal. */
type Entry = Omit<Chunk, "iv" | "tag"> & { iv: string; tag: string };

const hex = (bytes: Bytes) => Buffer.from(bytes).toString("hex");

export function checkUploadId(id: string): string {
  if (id.length > 64 || !/^[\p{L}\p{N}]+$/u.test(id.replaceAll("-", ""))) throw new VaultError("Invalid upload ID", 400);
  return id;
}

export class Uploads {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly store: Store, private readonly changes: Changes, private readonly keys: VaultKeys, private readonly telegram: Telegram, private readonly cache: Cache,
    private readonly chunkBytes: number, private readonly slots: number) {}

  /** `source` must be complete: whatever it holds is what gets published. */
  async upload(source: Source, parent: string, name: string, type: string, { id = crypto.randomUUID().replaceAll("-", ""), expected }: { id?: string; expected?: Expected } = {}): Promise<Node> {
    if (this.active >= this.slots) await new Promise<void>((ready) => this.waiting.push(ready));
    else this.active++;
    try {
      return await this.run(source, parent, name, type, id, expected);
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // Hands its slot over.
      else this.active--;
    }
  }

  private async run(source: Source, parent: string, name: string, type: string, id: string, expected: Expected | undefined): Promise<Node> {
    checkName(name);
    const target = publicPath(`${parent}/${name}`), key = this.keys.newFileKey();
    checkUploadId(id);
    this.begin(id, target, type, key, expected);
    const manifest: Entry[] = [];
    try {
      let whole = createHash("sha256");
      for (let start = 0; start < source.size; start += this.chunkBytes) {
        if (this.job(id)?.status !== "uploading") throw new VaultError("Upload cancelled");
        whole = await this.sendChunk(source, start, Math.min(this.chunkBytes, source.size - start), key, whole, (entry) => {
          manifest.push({ ...entry, chunk_index: manifest.length });
          this.store.run("UPDATE upload_jobs SET manifest = ?, updated_at = ? WHERE id = ?", JSON.stringify(manifest), timestamp(), id);
        });
      }
      return this.publish(id, manifest, source.size, whole.digest("hex"));
    } catch (error) {
      this.abort(id, manifest);
      throw error;
    }
  }

  private job(id: string): Job | null {
    return this.store.get<Job>("SELECT * FROM upload_jobs WHERE id = ?", id);
  }

  private begin(id: string, target: string, type: string, key: Bytes, expected: Expected | undefined): void {
    const { wrapped, iv } = this.keys.wrap(key);
    this.store.transaction(() => {
      if (this.job(id)) throw new VaultError("Upload ID already used or cancelled");
      const folder = this.changes.ensureFolder(splitPath(target).parent), old = this.changes.byPath(target);
      if (expected !== undefined && (old?.id !== expected?.id || old?.revision !== expected?.revision)) throw new VaultError("Remote file changed; sync conflict requires resolution");
      if (old && (old.is_directory || old.is_trash)) throw new VaultError("Destination is not an active regular file");
      this.store.insert("upload_jobs", {
        id, target_path: target, expected_parent_id: folder.id, expected_node_id: old?.id ?? null, expected_revision: old?.revision ?? null,
        encrypted_cek: wrapped, cek_iv: iv, mime_type: type, status: "uploading", manifest: "[]", updated_at: timestamp(),
      });
    });
  }

  /** Seals and sends one chunk, 1 MiB at a time. Returns the hash of the file up to its end. */
  private async sendChunk(source: Source, start: number, size: number, key: Bytes, before: Hash, accepted: (entry: Omit<Entry, "chunk_index">) => void): Promise<Hash> {
    const plaintext = key.length === 0, nonce = plaintext ? new Uint8Array(NONCE_BYTES) : randomBytes(NONCE_BYTES);
    const tags: Bytes[] = [], buffer = Buffer.allocUnsafe(Math.min(size, SEGMENT_BYTES));
    let digest = createHash("sha256"), whole = before, done = 0, cached = this.cache.begin();
    const read = async function* (this: Uploads): AsyncGenerator<Bytes> {
      // A rate-limited upload is sent again from the start.
      if (done) {
        await cached[Symbol.asyncDispose]();
        cached = this.cache.begin();
      }
      digest = createHash("sha256");
      whole = before.copy();
      done = 0;
      for (let index = 0; index < segmentCount(size); index++) {
        const { plainStart, plainLength } = segmentSpan(index, size);
        // Plaintext goes out as it is, so the connection may still hold the last piece; sealing makes a new one.
        const plain = await source.read(start + plainStart, plaintext ? Buffer.allocUnsafe(plainLength) : buffer.subarray(0, plainLength));
        digest.update(plain);
        whole.update(plain);
        const { body, tag } = plaintext ? { body: plain, tag: null } : sealSegment(key, nonce, index, size, plain);
        // The same key and nonce must never seal different data, so a source that changed ends the upload.
        if (tag && !Buffer.from(tag).equals(tags[index] ?? tag)) throw new Error("The upload source changed while it was being sent");
        if (tag) tags[index] = tag;
        await cached.write(body);
        if (tag) await cached.write(tag);
        done += plainLength;
        yield body;
        if (tag) yield tag;
      }
    }.bind(this);

    try {
      const stored = plaintext ? size : sealedSize(size);
      const { fileId, messageId } = await this.telegram.send({ size: stored, read }, `${crypto.randomUUID().replaceAll("-", "")}.bin`, "NAS encrypted blob");
      const entry = {
        tg_file_id: fileId, tg_message_id: messageId, plaintext_size: size, encrypted_size: stored, iv: hex(nonce), tag: hex(tags.at(-1) ?? new Uint8Array(TAG_BYTES)),
        sha256_hash: digest.digest("hex"), format_version: plaintext ? SINGLE : SEGMENTED,
      };
      accepted(entry); // Before anything else can fail.
      if (done !== size) throw new Error("Telegram answered before it had the whole chunk");
      await cached.commit(fileId);
      return whole;
    } finally {
      await cached[Symbol.asyncDispose]();
    }
  }

  private publish(id: string, manifest: Entry[], size: number, hash: string): Node {
    return this.store.transaction(() => {
      const job = this.job(id);
      if (job?.status !== "uploading") throw new VaultError("Upload cancelled or already completed");
      const old = this.changes.byPath(job.target_path);
      if ((old?.id ?? null) !== job.expected_node_id || (old?.revision ?? null) !== job.expected_revision) throw new VaultError("Destination changed during upload; original file preserved");
      const { parent, name } = splitPath(job.target_path), folder = this.changes.requireFolder(this.changes.byPath(parent));
      if (job.expected_parent_id !== null && folder.id !== job.expected_parent_id) throw new VaultError("Destination directory changed while upload was in progress");
      if (old && (old.is_directory || old.is_trash)) throw new VaultError("Destination changed during upload");

      const content = { size, sha256_hash: hash, mime_type: job.mime_type, encrypted_cek: job.encrypted_cek, cek_iv: job.cek_iv };
      let node: number;
      if (old) {
        node = old.id;
        this.changes.queueCleanup(this.changes.chunks(node));
        this.store.run("DELETE FROM file_chunks WHERE node_id = ?", node);
        this.store.run("UPDATE file_nodes SET size = ?, sha256_hash = ?, mime_type = ?, encrypted_cek = ?, cek_iv = ?, chunks_count = ?, revision = revision + 1, updated_at = ? WHERE id = ?",
          ...Object.values(content), manifest.length, timestamp(), node);
      } else node = this.changes.insertNode({ parent_id: folder.id, name, path: job.target_path, ...content }, manifest.length);
      for (const entry of manifest) this.changes.insertChunk(node, { ...entry, iv: Buffer.from(entry.iv, "hex"), tag: Buffer.from(entry.tag, "hex") });

      const published = this.changes.byId(node)!;
      // Stays for a day as a receipt, so a late cancel can't claim that it stopped this upload.
      this.store.run("UPDATE upload_jobs SET status = 'complete', expected_node_id = ?, expected_revision = ?, updated_at = ? WHERE id = ?", node, published.revision, timestamp(), id);
      return published;
    });
  }

  /** Returns false if the upload was already published. */
  cancel(id: string): boolean {
    checkUploadId(id);
    return this.store.transaction(() => {
      const job = this.job(id);
      if (job?.status === "complete") return false;
      if (job) this.store.run("UPDATE upload_jobs SET status = 'cancelled', updated_at = ? WHERE id = ?", timestamp(), id);
      // A browser can cancel before the upload itself has arrived.
      else this.store.insert("upload_jobs", { id, target_path: "", encrypted_cek: new Uint8Array(0), cek_iv: new Uint8Array(0), mime_type: "application/octet-stream", status: "cancelled", manifest: "[]", updated_at: timestamp() });
      return true;
    });
  }

  /** Forgets an upload that will not be published, and queues its blobs. */
  private abort(id: string, manifest?: Entry[]): void {
    this.store.transaction(() => {
      const job = this.job(id);
      if (job?.status === "complete") return;
      this.changes.queueCleanup(manifest ?? (JSON.parse(job?.manifest ?? "[]") as Entry[]));
      this.store.run("DELETE FROM upload_jobs WHERE id = ?", id);
    });
  }

  /** Once per start, before any upload: what a crash interrupted is never published. */
  recover(): void {
    for (const { id } of this.store.all<{ id: string }>("SELECT id FROM upload_jobs WHERE status <> 'complete'")) this.abort(id);
  }
}
