/** What the API and WebDAV share: one request with its context, and the answers to it. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProxyTrust } from "./addresses";
import { VaultError } from "./errors";
import type { Bytes } from "./crypto";

/** A malformed request. `where` names the bad field, as FastAPI does. */
export class InvalidRequest extends VaultError {
  constructor(readonly where: (string | number)[], reason: string) {
    super(reason, 422);
  }
}

export class Exchange {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly method: string;
  readonly client: string;
  readonly scheme: string;
  /** Aborts when the client goes away before it has the whole answer. */
  readonly signal: AbortSignal;

  constructor(readonly request: IncomingMessage, readonly response: ServerResponse, proxies: ProxyTrust) {
    const [path = "/", ...query] = (request.url ?? "/").replace(/^https?:\/\/[^/?]*/, "").split("?");
    try {
      this.path = decodeURIComponent(path) || "/";
    } catch {
      this.path = ""; // Matches no route.
    }
    this.query = new URLSearchParams(query.join("?"));
    this.method = request.method ?? "GET";
    const peer = (request.socket.remoteAddress ?? "").replace(/^::ffff:(?=\d+\.)/, "");
    this.client = proxies.client(peer, this.headers("x-forwarded-for"));
    const proto = this.headers("x-forwarded-proto").at(-1)?.trim();
    this.scheme = proxies.trusts(peer) && (proto === "http" || proto === "https") ? proto : "http";
    const control = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) control.abort();
    });
    this.signal = control.signal;
  }

  header(name: string): string | undefined {
    const value = this.request.headers[name];
    return Array.isArray(value) ? value.join(", ") : value;
  }

  /** Every line of a header that was sent more than once. Node would join or drop them. */
  headers(name: string): string[] {
    const raw = this.request.rawHeaders, values: string[] = [];
    for (let at = 0; at < raw.length; at += 2) if (raw[at]!.toLowerCase() === name) values.push(raw[at + 1]!);
    return values;
  }

  /** The body, in pieces. Throws if it breaks off, so nobody mistakes a part for the whole. */
  async *body(): AsyncGenerator<Bytes> {
    let received = 0;
    for await (const piece of this.request) {
      received += (piece as Bytes).length;
      yield piece as Bytes;
    }
    const expected = this.header("content-length") ?? this.header("x-expected-entity-length");
    if (!this.request.complete || (expected !== undefined && Number(expected) !== received)) throw new VaultError("The upload broke off before it was complete", 400);
  }

  async text(limit: number): Promise<string> {
    const pieces: Bytes[] = [];
    let size = 0;
    for await (const piece of this.body()) {
      size += piece.length;
      if (size > limit) throw new VaultError("Request body is too large", 413);
      pieces.push(piece);
    }
    return Buffer.concat(pieces).toString("utf8");
  }

  /** Sends a complete answer. A body that was never read would be taken for the next request, so then the connection ends. */
  send(status: number, body: string | Bytes = "", headers: Record<string, string> = {}): void {
    const { response, request } = this;
    if (response.headersSent) return void response.destroy();
    const unread = !request.complete && (request.headers["content-length"] ?? "0") !== "0" || (!request.complete && request.headers["transfer-encoding"] !== undefined);
    const size = typeof body === "string" ? Buffer.byteLength(body) : body.length;
    response.writeHead(status, { ...(status === 204 || status === 304 ? {} : { "Content-Length": String(size) }), ...headers, ...(unread ? { Connection: "close" } : {}) });
    response.end(this.method === "HEAD" || status === 204 || status === 304 ? undefined : body);
  }

  json(value: unknown, status = 200, headers: Record<string, string> = {}): void {
    this.send(status, JSON.stringify(value), { "Content-Type": "application/json", ...headers });
  }

  /** Streams pieces at the client's pace. After a failure the connection breaks, so the client knows the file is not whole. */
  async stream(status: number, headers: Record<string, string>, pieces: AsyncIterable<Bytes>): Promise<void> {
    const { response } = this;
    const iterator = pieces[Symbol.asyncIterator]();
    try {
      let next = await iterator.next(); // A failure here can still be answered properly.
      response.writeHead(status, headers);
      for (; !next.done; next = await iterator.next()) {
        if (this.signal.aborted) return;
        if (response.write(next.value)) continue;
        const ready = Promise.withResolvers<void>();
        response.once("drain", ready.resolve).once("close", ready.resolve);
        await ready.promise;
        response.off("drain", ready.resolve).off("close", ready.resolve);
      }
      response.end();
    } catch (error) {
      if (this.signal.aborted) return;
      if (response.headersSent) response.destroy();
      throw error;
    } finally {
      await iterator.return?.();
    }
  }
}

/** One byte range, or null for the whole. Several ranges are legal to ignore. */
export function parseRange(value: string | undefined, size: number): [first: number, last: number] | null {
  if (!value || value.includes(",")) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  const unsatisfiable = new VaultError("Requested range not satisfiable", 416, { "Content-Range": `bytes */${size}` });
  if (!match || (!match[1] && !match[2]) || !size) throw unsatisfiable;
  if (!match[1]) {
    if (!Number(match[2])) throw unsatisfiable;
    return [Math.max(0, size - Number(match[2])), size - 1];
  }
  const first = Number(match[1]), last = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (first > last) throw unsatisfiable;
  return [first, last];
}
