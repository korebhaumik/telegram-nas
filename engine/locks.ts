/** WebDAV locks. They live in memory, so a restart releases them. */
import { VaultError } from "./errors";

export interface Lock {
  token: string;
  path: string;
  shared: boolean;
  deep: boolean;
  /** The owner element as the client sent it, rendered as XML. */
  owner: string;
  expires: number;
}

const MAX_SECONDS = 604_800;

/** `Timeout: Second-60` or `Infinite`; the first choice that makes sense, a week at most. */
export function lockSeconds(header: string | undefined): number {
  const seconds = Number(/second-(\d+)/i.exec(header ?? "")?.[1] ?? MAX_SECONDS);
  return Math.min(Math.max(seconds, 1), MAX_SECONDS);
}

const isBelow = (path: string, folder: string) => path !== folder && path.startsWith(folder === "/" ? "/" : `${folder}/`);

export class Locks {
  private readonly locks = new Map<string, Lock>();

  private all(): Lock[] {
    const now = Date.now();
    for (const lock of this.locks.values()) if (lock.expires <= now) this.locks.delete(lock.token);
    return [...this.locks.values()];
  }

  /** The locks that apply to a path, its own and those of folders above it. */
  on(path: string): Lock[] {
    return this.all().filter((lock) => lock.path === path || (lock.deep && isBelow(path, lock.path)));
  }

  private below(path: string): Lock[] {
    return this.all().filter((lock) => isBelow(lock.path, path));
  }

  holds(path: string, token: string): boolean {
    return this.on(path).some((lock) => lock.token === token);
  }

  /** Throws 423 unless the client named a token for every lock in the way of changing `path`. */
  guard(path: string, tokens: Set<string>, { contents = false, membership = false } = {}): void {
    const folder = path.slice(0, path.lastIndexOf("/")) || "/";
    const inWay = [...this.on(path), ...(contents ? this.below(path) : []), ...(membership ? this.all().filter((lock) => lock.path === folder && !lock.deep) : [])];
    for (const { path: locked } of inWay) {
      // Holders of a shared lock each have their own token; one of them is enough.
      if (!inWay.some((lock) => lock.path === locked && tokens.has(lock.token))) throw new VaultError("Locked", 423);
    }
  }

  create(path: string, options: Pick<Lock, "shared" | "deep" | "owner">, seconds: number): Lock {
    const rivals = [...this.on(path), ...(options.deep ? this.below(path) : [])];
    if (rivals.some((lock) => !lock.shared || !options.shared)) throw new VaultError("Locked", 423);
    const lock = { ...options, path, token: `opaquelocktoken:${crypto.randomUUID()}`, expires: Date.now() + seconds * 1000 };
    this.locks.set(lock.token, lock);
    return lock;
  }

  refresh(path: string, tokens: Set<string>, seconds: number): Lock {
    const lock = this.on(path).find(({ token }) => tokens.has(token));
    if (!lock) throw new VaultError("No such lock", 412);
    lock.expires = Date.now() + seconds * 1000;
    return lock;
  }

  release(token: string): void {
    this.locks.delete(token);
  }

  /** After a delete or move there is nothing left to lock. */
  forget(path: string, { itself = true } = {}): void {
    for (const lock of [...this.below(path), ...(itself ? this.all().filter((item) => item.path === path) : [])]) this.locks.delete(lock.token);
  }
}
