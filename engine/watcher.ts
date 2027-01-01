/**
 * Copies a local folder into the vault, one way. It compares everything every few seconds, so it also notices
 * what changed while the engine was off. A file that was changed on both sides is left alone.
 */
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { mkdir, open, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Services } from "./app";
import { messageOf, VaultError } from "./errors";
import { log } from "./log";
import { expandHome } from "./settings";
import { Spool } from "./spool";
import { cleanPath, splitPath } from "./tree";
import { guessType, UNKNOWN_TYPE } from "./types";

const EVERY_MS = 5000;
/** In place of a hash, as the Python engine records folders. */
const FOLDER = "<directory>";

interface Entry {
  path: string;
  sha256_hash: string;
  node_id: number;
  revision: number;
}

const versionOf = ({ ino, size, mtimeNs }: BigIntStats) => `${ino}-${size}-${mtimeNs}`;

export class Watcher {
  private readonly folder: string;
  private readonly stopping = new AbortController();
  private loop: Promise<void> = Promise.resolve();
  /** Hashes of files that have not changed since they were last read. */
  private readonly known = new Map<string, { version: string; hash: string }>();
  /** Problems already in the log, so a conflict isn't reported every few seconds. */
  private readonly reported = new Map<string, string>();

  constructor(private readonly services: Services) {
    this.folder = resolve(expandHome(services.settings.watcher.shown));
  }

  start(): void {
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.race([this.loop, Bun.sleep(3000)]);
  }

  private async run(): Promise<void> {
    const { signal } = this.stopping;
    while (!signal.aborted) {
      await this.attempt("", () => this.scan());
      const next = Promise.withResolvers<void>(), timer = setTimeout(next.resolve, EVERY_MS), wake = () => next.resolve();
      signal.addEventListener("abort", wake, { once: true });
      if (!signal.aborted) await next.promise;
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
    }
  }

  private async attempt(path: string, work: () => void | Promise<void>): Promise<void> {
    try {
      await work();
      this.reported.delete(path);
    } catch (error) {
      if (this.stopping.signal.aborted) return;
      const problem = messageOf(error);
      if (this.reported.get(path) !== problem) log.warn(`Local sync conflict/failure for ${path || "the synced folder"}: ${problem}`);
      this.reported.set(path, problem);
    }
  }

  private entry(path: string): Entry | null {
    return this.services.store.get<Entry>("SELECT * FROM sync_entries WHERE path = ?", path);
  }

  private record(path: string, hash: string, node: { id: number; revision: number }): void {
    this.services.store.run(`INSERT INTO sync_entries (path, sha256_hash, node_id, revision) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT (path) DO UPDATE SET sha256_hash = ?2, node_id = ?3, revision = ?4 WHERE sha256_hash <> ?2 OR node_id <> ?3 OR revision <> ?4`, path, hash, node.id, node.revision);
  }

  private async scan(): Promise<void> {
    const { store, changes } = this.services, { signal } = this.stopping;
    const tracked = store.all<Entry>("SELECT * FROM sync_entries ORDER BY path");
    // Once files were synced, a missing folder is more likely an unplugged drive than a wish to delete everything.
    if (!tracked.length) await mkdir(this.folder, { recursive: true });
    const present = new Set<string>();
    for await (const { path, isFolder } of this.walk("")) {
      if (signal.aborted) return;
      present.add(path);
      await this.attempt(path, async () => {
        if (!isFolder) return await this.syncFile(path);
        const node = changes.createFolder(path);
        if (!this.entry(path)) this.record(path, FOLDER, node);
      });
    }
    for (const entry of tracked) {
      if (signal.aborted) return;
      if (!present.has(entry.path)) await this.attempt(entry.path, () => this.removeRemote(entry));
    }
  }

  /** Every visible file and folder. Throws if one can't be read: what is unreadable must not count as deleted. */
  private async *walk(inside: string): AsyncGenerator<{ path: string; isFolder: boolean }> {
    for (const item of await readdir(join(this.folder, inside), { withFileTypes: true })) {
      if (item.name.startsWith(".") || !(item.isDirectory() || item.isFile())) continue;
      const path = `${inside}/${item.name}`;
      yield { path, isFolder: item.isDirectory() };
      if (item.isDirectory()) yield* this.walk(path);
    }
  }

  private async syncFile(path: string): Promise<void> {
    cleanPath(path);
    const local = join(this.folder, path), version = versionOf(await stat(local, { bigint: true }));
    const known = this.known.get(path), remote = this.services.tree.byPath(path);
    if (known?.version === version && remote?.sha256_hash === known.hash) return this.record(path, known.hash, remote);

    await using file = await open(local, "r");
    await using spool = await Spool.create();
    const before = versionOf(await file.stat({ bigint: true })), digest = createHash("sha256");
    for await (const piece of file.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) {
      digest.update(piece as Uint8Array);
      await spool.write(piece as Uint8Array);
    }
    if (versionOf(await stat(local, { bigint: true })) !== before) throw new VaultError("File changed while being read; retrying next scan");
    const hash = digest.digest("hex");
    this.known.set(path, { version: before, hash });

    const current = this.services.tree.byPath(path), tracked = this.entry(path);
    if (current && !current.is_directory && current.sha256_hash === hash) return this.record(path, hash, current);
    if (tracked && !current) throw new VaultError("Remote file was removed or moved; refusing to recreate it automatically");
    if (current && (tracked?.node_id !== current.id || tracked.revision !== current.revision)) throw new VaultError("Remote file changed; refusing to overwrite it");
    const { parent, name } = splitPath(path);
    const node = await this.services.uploads.upload(spool, parent, name, guessType(name) ?? UNKNOWN_TYPE, { expected: current && { id: current.id, revision: current.revision } });
    this.record(path, hash, node);
  }

  /** What was deleted here goes to the trash there, unless it was changed in the meantime. */
  private async removeRemote(entry: Entry): Promise<void> {
    if (await stat(join(this.folder, entry.path)).then(() => true, () => false)) return; // It is back, or can't be judged now.
    const { store, tree, changes } = this.services, node = tree.byPath(entry.path);
    if (node && (node.id !== entry.node_id || node.revision !== entry.revision)) throw new VaultError("Remote file changed; refusing to delete it");
    if (node) changes.remove(node.id, false);
    store.run("DELETE FROM sync_entries WHERE path = ?", entry.path);
    this.known.delete(entry.path);
  }
}
