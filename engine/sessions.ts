/**
 * Resumable uploads. Parts arrive in order and are kept as `<id>.part` next to `<id>.json`, in the same form as
 * the Python engine keeps them. The length of the part file is where to go on after an interruption.
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, open, readdir, stat, statfs, truncate, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { Bytes } from "./crypto";
import { messageOf, VaultError } from "./errors";
import { log } from "./log";
import { readExactly } from "./spool";
import { TelegramError } from "./telegram";
import { checkName, describe, publicPath } from "./tree";
import { checkUploadId, type Uploads } from "./uploads";

type State = "receiving" | "publishing" | "complete" | "failed";
interface Meta {
  parent_path: string;
  filename: string;
  size: number;
  mime_type: string;
  state: State;
  error: string | null;
  node: unknown;
  created_at: number;
}
export type Session = Meta & { upload_id: string; received: number };

const SPARE_BYTES = 64 * 1024 * 1024;

export class Sessions {
  private readonly folder: string;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly publishing = new Set<string>();

  constructor(vaultDir: string, private readonly uploads: Uploads, private readonly partMaxBytes: number) {
    this.folder = join(vaultDir, "upload-sessions");
  }

  private path(id: string, kind: "json" | "part"): string {
    return join(this.folder, `${checkUploadId(id)}.${kind}`);
  }

  /** One request at a time per session. */
  private async exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.queues.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    this.queues.set(id, turn);
    try {
      return await turn;
    } finally {
      if (this.queues.get(id) === turn) this.queues.delete(id);
    }
  }

  private save(id: string, meta: Meta): void {
    const path = this.path(id, "json");
    writeFileSync(`${path}.tmp`, JSON.stringify(meta));
    renameSync(`${path}.tmp`, path);
  }

  private async read(id: string): Promise<Session> {
    const path = this.path(id, "json");
    if (!existsSync(path)) throw new VaultError("Upload session not found or expired", 404);
    const meta = JSON.parse(readFileSync(path, "utf8")) as Meta;
    const part = await stat(this.path(id, "part")).catch(() => null);
    return { ...meta, upload_id: id, received: part?.size ?? (meta.state === "complete" ? meta.size : 0) };
  }

  private async settle(id: string, state: State, { error = null, node = null }: { error?: string | null; node?: unknown } = {}): Promise<void> {
    const { upload_id, received, ...meta } = await this.read(id);
    this.save(id, { ...meta, state, error, node });
    if (state === "complete" || state === "failed") rmSync(this.path(id, "part"), { force: true });
  }

  create(id: string, parent: string, name: string, size: number, type: string): Promise<Session> {
    checkUploadId(id);
    checkName(name);
    const folder = publicPath(parent || "/");
    if (size < 0) throw new VaultError("Invalid upload size", 400);
    return this.exclusive(id, async () => {
      await mkdir(this.folder, { recursive: true });
      if (existsSync(this.path(id, "json"))) throw new VaultError("Upload ID already used");
      const { bavail, bsize } = await statfs(this.folder);
      if (bavail * bsize < size + SPARE_BYTES) throw new VaultError("Not enough free disk space to stage this upload", 507);
      writeFileSync(this.path(id, "part"), "");
      this.save(id, { parent_path: folder, filename: name, size, mime_type: type, state: "receiving", error: null, node: null, created_at: Date.now() / 1000 });
      return this.read(id);
    });
  }

  async get(id: string): Promise<Session> {
    const session = await this.read(id);
    if (session.state !== "publishing" || this.publishing.has(id)) return session;
    await this.settle(id, "failed", { error: "Engine restarted while publishing; upload again" });
    return this.read(id);
  }

  /** Adds one part. If the connection drops, what arrived is kept. */
  append(id: string, offset: number, pieces: AsyncIterable<Bytes>): Promise<number> {
    return this.exclusive(id, async () => {
      const { state, received, size } = await this.read(id);
      if (state !== "receiving") throw new VaultError("Upload session is no longer accepting parts");
      if (offset !== received) throw new VaultError(`Part offset mismatch; resume at ${received}`);
      const limit = Math.min(this.partMaxBytes, size - offset), part = this.path(id, "part");
      let written = 0;
      {
        await using file = await open(part, "a");
        for await (const piece of pieces) {
          written += piece.length;
          if (written > limit) break;
          await file.writeFile(piece);
        }
      }
      if (written > limit) {
        await truncate(part, offset);
        throw new VaultError("Part exceeds the allowed size", 413);
      }
      const now = new Date();
      await utimes(this.path(id, "json"), now, now); // Postpones the expiry.
      return offset + written;
    });
  }

  /** Publishes in the background: that can outlast the patience of a proxy. Ask `get` for the result. */
  complete(id: string): Promise<Session> {
    return this.exclusive(id, async () => {
      const session = await this.get(id);
      if (session.state !== "receiving") return session;
      if (session.received !== session.size) throw new VaultError(`Upload incomplete; resume at ${session.received}`);
      await this.settle(id, "publishing");
      this.publishing.add(id);
      void this.publish(session).catch((error) => log.error(`Could not record the result of an upload: ${messageOf(error)}`)).finally(() => this.publishing.delete(id));
      return this.read(id);
    });
  }

  private async publish({ upload_id: id, parent_path, filename, mime_type, size }: Session): Promise<void> {
    try {
      await using file = await open(this.path(id, "part"), "r");
      const source = { size, read: (start: number, into: Bytes) => readExactly(file, start, into) };
      const node = await this.uploads.upload(source, parent_path, filename, mime_type, { id });
      await this.settle(id, "complete", { node: describe(node) });
    } catch (error) {
      const known = error instanceof TelegramError ? error.answer : error;
      if (!(known instanceof VaultError)) log.error(`Resumable upload failed: ${error instanceof Error ? error.stack : String(error)}`);
      await this.settle(id, "failed", { error: known instanceof VaultError ? known.message : "Upload failed: internal error" });
    }
  }

  /** Forgets a session that is still receiving. One being published is stopped through its job. */
  async discard(id: string): Promise<void> {
    const session = await this.read(id).catch((error) => {
      if (error instanceof VaultError) return null;
      throw error;
    });
    if (session?.state === "receiving") await this.exclusive(id, async () => this.delete(id));
  }

  private delete(id: string): void {
    for (const kind of ["part", "json"] as const) rmSync(this.path(id, kind), { force: true });
  }

  async expire(idleMs: number): Promise<void> {
    for (const name of await readdir(this.folder).catch(() => [])) {
      const id = name.endsWith(".json") ? name.slice(0, -5) : "";
      if (!id || this.publishing.has(id) || this.queues.has(id)) continue;
      const found = await stat(join(this.folder, name)).catch(() => null);
      if (found && found.mtimeMs < Date.now() - idleMs) this.delete(id);
    }
  }
}
