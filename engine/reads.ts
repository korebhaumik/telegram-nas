/** Reading files: a lease protects the blobs, and no byte is released before its tag has been checked. */
import { createHash } from "node:crypto";
import type { Cache } from "./cache";
import { type Chunk, isCompleteFile, openSegment, openSingle, segmentCount, SEGMENT_BYTES, segmentSpan, SINGLE } from "./chunks";
import type { Bytes, VaultKeys } from "./crypto";
import { type Store, timestamp } from "./db";
import { VaultError } from "./errors";
import { type Telegram, TelegramError } from "./telegram";
import type { Node, Tree } from "./tree";

const LEASE_MS = 3_600_000;
const damaged = () => new VaultError("File chunk integrity verification failed", 422);

export interface OpenFile extends Disposable {
  node: Node;
  chunks: Chunk[];
  key: Bytes;
}

export class Reader {
  constructor(private readonly store: Store, private readonly tree: Tree, private readonly keys: VaultKeys, private readonly telegram: Telegram, private readonly cache: Cache) {}

  /** The file's chunks and key, if its records are complete. */
  contents(node: Node): { chunks: Chunk[]; key: Bytes } {
    const chunks = this.tree.chunks(node.id);
    if (!isCompleteFile(node.size, chunks)) throw new VaultError("Incomplete or corrupt chunk manifest", 422);
    try {
      return { chunks, key: node.encrypted_cek && node.cek_iv ? this.keys.unwrap(node.encrypted_cek, node.cek_iv) : new Uint8Array(0) };
    } catch {
      throw new VaultError("Cannot decrypt file: vault key mismatch", 422);
    }
  }

  /** Until this is disposed, cleanup leaves the file's blobs alone, also when the file is replaced or deleted. */
  open(nodeId: number, revision?: number): OpenFile {
    const lease = crypto.randomUUID().replaceAll("-", "");
    const until = () => timestamp(Date.now() + LEASE_MS);
    const file = this.store.transaction(() => {
      const node = this.tree.byId(nodeId);
      if (!node || node.is_directory || node.is_trash) throw new VaultError("File not found", 404);
      if (revision !== undefined && node.revision !== revision) throw new VaultError("File changed; refresh the directory before reading it");
      this.tree.requireFolder(node.parent_id === null ? null : this.tree.byId(node.parent_id));
      const contents = this.contents(node);
      this.store.insert("read_leases", { id: lease, blobs: JSON.stringify(contents.chunks.map((chunk) => chunk.tg_file_id)), expires_at: until() });
      return { node, ...contents };
    });
    const renewal = setInterval(() => this.store.run("UPDATE read_leases SET expires_at = ? WHERE id = ?", until(), lease), 60_000);
    let closed = false;
    return {
      ...file,
      [Symbol.dispose]: () => {
        if (closed) return;
        closed = true;
        clearInterval(renewal);
        this.store.run("DELETE FROM read_leases WHERE id = ?", lease);
      },
    };
  }

  /** Bytes first..last of a file, in pieces of at most 1 MiB. */
  async *range(file: { chunks: Chunk[]; key: Bytes }, first: number, last: number, signal?: AbortSignal): AsyncGenerator<Bytes> {
    const parts: { chunk: Chunk; from: number; to: number }[] = [];
    let offset = 0;
    for (const chunk of file.chunks) {
      const from = Math.max(0, first - offset), to = Math.min(chunk.plaintext_size - 1, last - offset);
      if (from <= to) parts.push({ chunk, from, to });
      offset += chunk.plaintext_size;
    }
    // A format-1 chunk arrives as a whole, so the next one is fetched while this one is sent. At most two are in memory.
    let upcoming: Promise<Bytes> | null = null;
    try {
      for (const [index, { chunk, from, to }] of parts.entries()) {
        if (chunk.format_version !== SINGLE) {
          yield* this.segments(chunk, file.key, from, to, signal);
          continue;
        }
        const plain: Bytes = await (upcoming ?? this.single(chunk, file.key, signal));
        const next = parts[index + 1]?.chunk;
        upcoming = next?.format_version === SINGLE ? this.single(next, file.key, signal) : null;
        upcoming?.catch(() => {}); // Reported when its turn comes.
        for (let at = from; at <= to; at += SEGMENT_BYTES) yield plain.subarray(at, Math.min(to + 1, at + SEGMENT_BYTES));
      }
    } finally {
      await upcoming?.catch(() => {});
    }
  }

  private async *segments(chunk: Chunk, key: Bytes, from: number, to: number, signal?: AbortSignal): AsyncGenerator<Bytes> {
    const size = chunk.plaintext_size, last = Math.floor(to / SEGMENT_BYTES);
    let index = Math.floor(from / SEGMENT_BYTES);
    const wanted = (plain: Bytes, at: number) => {
      const start = at * SEGMENT_BYTES;
      return plain.subarray(Math.max(from, start) - start, Math.min(to + 1, start + plain.length) - start);
    };

    for (; index <= last; index++) {
      const { sealedStart, sealedLength } = segmentSpan(index, size);
      const sealed = await this.cache.read(chunk.tg_file_id, { start: sealedStart, length: sealedLength });
      if (sealed?.length !== sealedLength) break;
      let plain: Bytes;
      try {
        plain = openSegment(key, chunk.iv, index, size, sealed);
      } catch {
        await this.cache.remove(chunk.tg_file_id); // Telegram still has the good copy.
        break;
      }
      yield wanted(plain, index);
    }

    for (let failures = 0; index <= last; ) {
      // Only a download of the whole chunk is worth caching.
      const pending = index === 0 && last === segmentCount(size) - 1 ? this.cache.begin() : null;
      const end = segmentSpan(last, size);
      try {
        let held: Bytes[] = [], length = 0;
        for await (const piece of this.telegram.stream(chunk.tg_file_id, segmentSpan(index, size).sealedStart, end.sealedStart + end.sealedLength - 1, signal)) {
          held.push(piece);
          length += piece.length;
          while (index <= last && length >= segmentSpan(index, size).sealedLength) {
            const need = segmentSpan(index, size).sealedLength;
            const joined = held.length === 1 ? held[0]! : Buffer.concat(held, length);
            const sealed = joined.subarray(0, need);
            held = length > need ? [joined.subarray(need)] : [];
            length -= need;
            let plain: Bytes;
            try {
              plain = openSegment(key, chunk.iv, index, size, sealed);
            } catch {
              throw damaged();
            }
            await pending?.write(sealed);
            yield wanted(plain, index);
            index++;
          }
        }
        if (index <= last) throw damaged();
        await pending?.commit(chunk.tg_file_id);
      } catch (error) {
        if (!(error instanceof TelegramError) || signal?.aborted || ++failures >= 5) throw error;
        await Bun.sleep(1000 * 2 ** failures); // Then go on from the first segment that is still missing.
      } finally {
        await pending?.[Symbol.asyncDispose]();
      }
    }
  }

  private async single(chunk: Chunk, key: Bytes, signal?: AbortSignal): Promise<Bytes> {
    const cached = await this.cache.read(chunk.tg_file_id);
    if (cached) {
      try {
        return openSingle(chunk, cached, key);
      } catch {
        await this.cache.remove(chunk.tg_file_id);
      }
    }
    const data = await this.telegram.download(chunk.tg_file_id, chunk.encrypted_size, signal);
    let plain: Bytes;
    try {
      plain = openSingle(chunk, data, key);
    } catch {
      throw damaged();
    }
    await this.cache.put(chunk.tg_file_id, data);
    return plain;
  }

  /** Downloads and checks every chunk, past the cache. For audits. */
  async verifyRemote(node: Node): Promise<void> {
    const { chunks, key } = this.contents(node);
    const whole = createHash("sha256");
    for (const chunk of chunks) {
      const digest = createHash("sha256");
      const add = (plain: Bytes) => (digest.update(plain), whole.update(plain));
      try {
        if (chunk.format_version === SINGLE) add(openSingle(chunk, await this.telegram.download(chunk.tg_file_id, chunk.encrypted_size), key));
        else {
          let index = 0, held = Buffer.alloc(0);
          for await (const piece of this.telegram.stream(chunk.tg_file_id, 0, chunk.encrypted_size - 1)) {
            held = Buffer.concat([held, piece]);
            for (let need; index < segmentCount(chunk.plaintext_size) && held.length >= (need = segmentSpan(index, chunk.plaintext_size).sealedLength); index++) {
              add(openSegment(key, chunk.iv, index, chunk.plaintext_size, held.subarray(0, need)));
              held = held.subarray(need);
            }
          }
        }
      } catch (error) {
        if (error instanceof TelegramError || error instanceof VaultError) throw error;
        throw new Error("Remote chunk integrity mismatch");
      }
      if (digest.digest("hex") !== chunk.sha256_hash) throw new Error("Remote chunk integrity mismatch");
    }
    if (node.sha256_hash && whole.digest("hex") !== node.sha256_hash) throw new Error("File hash mismatch");
  }
}
