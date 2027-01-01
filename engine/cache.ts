/** Sealed chunks on disk, least recently used first out. Losing the cache never loses data. */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { type FileHandle, mkdir, open, readFile, rename, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { Bytes } from "./crypto";
import { messageOf } from "./errors";
import { log } from "./log";

const LEGACY_BYTES = 20_000_000;

export class Cache {
  private readonly folder: string;
  private readonly entries = new Map<string, { size: number; used: number }>();
  private total = 0;

  /** `protectLegacy`: keep chunks that hosted Telegram can no longer serve. */
  constructor(root: string, private readonly maxBytes: number, private readonly protectLegacy: boolean) {
    this.folder = join(root, "chunks");
    for (const name of ["chunks", "thumbnails"]) mkdirSync(join(root, name), { recursive: true });
    for (const name of readdirSync(this.folder)) {
      const path = join(this.folder, name);
      if (name.startsWith(".pending-")) unlinkSync(path); // Left by a crash; nobody else writes here.
      else if (name.endsWith(".chunk")) {
        const { size, atimeMs } = statSync(path);
        this.entries.set(name, { size, used: atimeMs });
        this.total += size;
      }
    }
  }

  private name(id: string): string {
    return `${/^[\p{L}\p{N}._-]+$/u.test(id) ? id : createHash("sha256").update(id).digest("hex")}.chunk`;
  }

  private record(name: string, size: number): void {
    this.total += size - (this.entries.get(name)?.size ?? 0);
    this.entries.set(name, { size, used: Date.now() });
  }

  private forget(name: string): void {
    this.total -= this.entries.get(name)?.size ?? 0;
    this.entries.delete(name);
  }

  /** Part of a cached chunk, or all of it; null if it is not there. */
  async read(id: string, range?: { start: number; length: number }): Promise<Buffer | null> {
    const name = this.name(id), path = join(this.folder, name);
    let file: FileHandle | undefined;
    try {
      let data: Buffer;
      if (range) {
        file = await open(path, "r");
        const buffer = Buffer.allocUnsafe(range.length);
        const { bytesRead } = await file.read(buffer, 0, range.length, range.start);
        data = buffer.subarray(0, bytesRead);
        this.record(name, (await file.stat()).size);
      } else {
        data = await readFile(path);
        this.record(name, data.length);
      }
      const now = new Date();
      await utimes(path, now, now).catch(() => {}); // A read-only cache can still be read.
      return data;
    } catch {
      this.forget(name);
      return null;
    } finally {
      await file?.close();
    }
  }

  async put(id: string, data: Bytes): Promise<void> {
    await using pending = this.begin();
    await pending.write(data);
    await pending.commit(id);
  }

  /** An entry that is filled piece by piece and only becomes visible on commit. */
  begin(): PendingEntry {
    return new PendingEntry(this.folder, async (temporary, id, size) => {
      const name = this.name(id);
      await rename(temporary, join(this.folder, name));
      this.record(name, size);
      if (this.total > this.maxBytes) await this.prune();
    });
  }

  async remove(id: string): Promise<void> {
    const name = this.name(id);
    this.forget(name);
    await rm(join(this.folder, name), { force: true }).catch(() => log.warn("A cache entry could not be removed"));
  }

  private isProtected(size: number): boolean {
    return this.protectLegacy && size > LEGACY_BYTES;
  }

  /** Down to 80% of the limit, so this doesn't run again for every chunk. */
  private async prune(): Promise<void> {
    for (const [name, { size }] of [...this.entries].sort(([, a], [, b]) => a.used - b.used)) {
      if (this.total <= this.maxBytes * 0.8) return;
      if (this.isProtected(size)) continue;
      this.forget(name);
      await rm(join(this.folder, name), { force: true });
    }
  }

  async clear(): Promise<void> {
    for (const [name, { size }] of [...this.entries]) {
      if (this.isProtected(size)) continue;
      this.forget(name);
      await rm(join(this.folder, name), { force: true });
    }
  }

  stats() {
    const sizes = [...this.entries.values()].map(({ size }) => size);
    return { cached_chunks_count: sizes.length, cached_bytes: this.total, max_cache_bytes: this.maxBytes, protected_legacy_chunks: sizes.filter((size) => size > LEGACY_BYTES).length };
  }
}

/** A full disk or any other failure here only costs the cache entry, so nothing is thrown. */
class PendingEntry implements AsyncDisposable {
  private readonly path: string;
  private file: FileHandle | null = null;
  private failed = false;
  private size = 0;

  constructor(private readonly folder: string, private readonly publish: (temporary: string, id: string, size: number) => Promise<void>) {
    this.path = join(folder, `.pending-${crypto.randomUUID()}`);
  }

  async write(data: Bytes): Promise<void> {
    await this.attempt(async () => {
      if (!this.file) {
        await mkdir(this.folder, { recursive: true });
        this.file = await open(this.path, "wx");
      }
      await this.file.writeFile(data);
      this.size += data.length;
    });
  }

  async commit(id: string): Promise<void> {
    if (!this.file) return;
    await this.attempt(async () => {
      await this.file!.close();
      this.file = null;
      await this.publish(this.path, id, this.size);
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.file?.close().catch(() => {});
    this.file = null;
    await rm(this.path, { force: true }).catch(() => {});
  }

  private async attempt(work: () => Promise<void>): Promise<void> {
    if (this.failed) return;
    try {
      await work();
    } catch (error) {
      this.failed = true;
      log.warn(`Cache write failed (remote data remains authoritative): ${messageOf(error)}`);
    }
  }
}
