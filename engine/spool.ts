/** Where an upload waits until all of it has arrived. */
import { type FileHandle, open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bytes } from "./crypto";

/** Something complete that can be read more than once, as a rate-limited upload must be. */
export interface Source {
  size: number;
  /** Fills `into` and returns it. The caller owns that buffer, so one is enough for a whole upload. */
  read: (start: number, into: Bytes) => Promise<Bytes>;
}

export async function readExactly(file: FileHandle, start: number, into: Bytes): Promise<Bytes> {
  for (let at = 0; at < into.length; ) {
    const { bytesRead } = await file.read(into, at, into.length - at, start + at);
    if (!bytesRead) throw new Error("The staged upload is shorter than expected");
    at += bytesRead;
  }
  return into;
}

/** A temporary file without a name: whatever happens to the engine, nothing of it stays on disk. */
export class Spool implements Source, AsyncDisposable {
  size = 0;
  private constructor(private readonly file: FileHandle) {}

  static async create(): Promise<Spool> {
    const path = join(tmpdir(), `telegram-nas-${crypto.randomUUID()}`);
    const file = await open(path, "wx+", 0o600);
    await unlink(path);
    return new Spool(file);
  }

  static async from(pieces: AsyncIterable<Bytes>): Promise<Spool> {
    const spool = await Spool.create();
    try {
      for await (const piece of pieces) await spool.write(piece);
      return spool;
    } catch (error) {
      await spool[Symbol.asyncDispose]();
      throw error;
    }
  }

  async write(piece: Bytes): Promise<void> {
    for (let at = 0; at < piece.length; ) at += (await this.file.write(piece, at, piece.length - at, this.size + at)).bytesWritten;
    this.size += piece.length;
  }

  read(start: number, into: Bytes): Promise<Bytes> {
    return readExactly(this.file, start, into);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.file.close();
  }
}
