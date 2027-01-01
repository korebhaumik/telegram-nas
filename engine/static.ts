/** The dashboard's exported pages, when they are on this machine. */
import { existsSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Exchange } from "./http";
import { guessType, UNKNOWN_TYPE } from "./types";

const PAGES = ["/inbox", "/trash", "/system"];
const NO_DASHBOARD = {
  status: "online", service: "Telegram-NAS API",
  message: "Frontend static export not found. Access Next.js frontend dev server at http://localhost:3000 or build static export with 'cd frontend && bun run build:export'.",
};

export class Dashboard {
  private readonly root: string | null;

  constructor(homeDir: string) {
    const found = [resolve(homeDir, "../frontend/out"), resolve(homeDir, "frontend/out")].find((folder) => existsSync(folder));
    this.root = found ? realpathSync(found) : null;
  }

  private find(path: string): string | null {
    if (!this.root || path.includes("\0")) return null;
    try {
      const real = realpathSync(join(this.root, path));
      if (real !== this.root && !real.startsWith(this.root + sep)) return null;
      return statSync(real).isDirectory() ? this.find(join(path, "index.html")) : real;
    } catch {
      return null;
    }
  }

  /** Returns false if there is nothing to show at this path. */
  async serve(exchange: Exchange): Promise<boolean> {
    const { path, method } = exchange;
    if (method !== "GET" && method !== "HEAD") return false;
    const page = PAGES.includes(path) ? this.find(`${path}.html`) ?? this.find("/") : this.find(path);
    if (!page) {
      if (path === "/" || PAGES.includes(path)) return exchange.json(NO_DASHBOARD), true;
      const missing = this.find("/404.html");
      if (missing) await this.send(exchange, missing, 404);
      return missing !== null;
    }
    await this.send(exchange, page, 200);
    return true;
  }

  private async send(exchange: Exchange, path: string, status: number): Promise<void> {
    const { size, mtimeMs } = statSync(path), etag = `"${Math.floor(mtimeMs).toString(36)}-${size.toString(36)}"`;
    const type = guessType(path) ?? UNKNOWN_TYPE;
    const headers = { "Content-Type": type.startsWith("text/") ? `${type}; charset=utf-8` : type, ETag: etag, "Last-Modified": new Date(mtimeMs).toUTCString() };
    if (status === 200 && exchange.header("if-none-match")?.includes(etag)) return exchange.send(304, "", headers);
    exchange.send(status, new Uint8Array(await Bun.file(path).arrayBuffer()), headers);
  }
}
