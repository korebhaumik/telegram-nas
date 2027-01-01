/** Everything in WebDAV that changes the vault. A file is replaced only once all of its new content has arrived. */
import { VaultError } from "./errors";
import type { Exchange } from "./http";
import { lockSeconds } from "./locks";
import { Spool } from "./spool";
import { publicPath, splitPath } from "./tree";
import { type DavHandler, found, multistatus, type Resource, WebDav, XML_TYPE } from "./webdav";
import { child, elements, renderXml, textOf } from "./xml";

const DEFAULT_TYPE = "application/octet-stream";

export class WritableDav extends WebDav {
  protected override methods(): Record<string, DavHandler> {
    return {
      ...super.methods(),
      PUT: (exchange, path, resource) => this.put(exchange, path, resource),
      MKCOL: (exchange, path, resource) => this.makeFolder(exchange, path, resource),
      DELETE: (exchange, _, resource) => this.delete(exchange, found(resource)),
      COPY: (exchange, _, resource) => this.transfer(exchange, found(resource), false),
      MOVE: (exchange, _, resource) => this.transfer(exchange, found(resource), true),
      LOCK: (exchange, path) => this.lock(exchange, path),
      UNLOCK: (exchange, path) => this.unlock(exchange, path),
      PROPPATCH: (exchange, path) => this.patchProperties(exchange, path),
    };
  }

  // --- Conditions --------------------------------------------------------

  /** The vault path behind a URL or absolute path on this server; null if it is somewhere else. */
  private localPath(exchange: Exchange, url: string): string | null {
    const absolute = /^https?:\/\/([^/?#]*)(.*)$/i.exec(url);
    if (absolute) {
      const plain = (host: string) => host.trim().toLowerCase().replace(/:(80|443)$/, "");
      if (![exchange.header("host") ?? "", ...exchange.headers("x-forwarded-host")].some((host) => plain(host) === plain(absolute[1]!))) return null;
    }
    let path: string;
    try {
      path = decodeURIComponent((absolute?.[2] ?? url).split(/[?#]/)[0]!);
    } catch {
      throw new VaultError("Invalid URL", 400);
    }
    return this.serves(path) ? publicPath(path.slice(this.mount.length)) : null;
  }

  /** Checks the If header and returns every lock token in it. */
  private tokens(exchange: Exchange, path: string): Set<string> {
    const header = exchange.header("if"), tokens = new Set<string>();
    if (!header) return tokens;
    let target: string | null = path, satisfied = false, lists = 0;
    for (const [, resource, list] of header.matchAll(/<([^>]*)>|\(([^)]*)\)/g)) {
      if (resource !== undefined) {
        target = this.localPath(exchange, resource);
        continue;
      }
      lists++;
      let holds = true;
      for (const [, not, token, etag] of list!.matchAll(/(not\s*)?(?:<([^>]*)>|\[([^\]]*)\])/gi)) {
        if (token) tokens.add(token);
        const at: Resource | null = target === null ? null : this.find(target);
        const isTrue = target !== null && (token !== undefined ? this.locks.holds(target, token) : at !== null && this.etag(at) === etag!.trim().replace(/^W\//, ""));
        if (isTrue === Boolean(not)) holds = false;
      }
      satisfied ||= holds;
    }
    if (!lists) throw new VaultError("Malformed If header", 400);
    if (!satisfied) throw new VaultError("Precondition Failed", 412);
    return tokens;
  }

  private requireParent(path: string): void {
    const parent = this.find(splitPath(path).parent);
    if (!parent?.folder) throw new VaultError("The parent folder does not exist", 409);
  }

  // --- Files and folders -------------------------------------------------

  private async put(exchange: Exchange, path: string, resource: Resource | null): Promise<void> {
    if (resource?.folder) throw new VaultError("A folder has no content", 405);
    this.requireParent(path);
    if (exchange.header("content-range")) throw new VaultError("Partial uploads are not supported", 501);
    this.checkConditions(exchange, resource);
    this.locks.guard(path, this.tokens(exchange, path), { membership: !resource });
    if (resource && !resource.node) {
      for await (const _ of exchange.body()); // Finder wants its .DS_Store accepted; it is not kept.
      return exchange.send(201);
    }
    const expected = resource?.node ? { id: resource.node.id, revision: resource.node.revision } : null;
    await using spool = await Spool.from(exchange.body()); // Throws if the upload breaks off.
    const { parent, name } = splitPath(path);
    const node = await this.services.uploads.upload(spool, parent, name, exchange.header("content-type") || DEFAULT_TYPE, { expected });
    exchange.send(resource ? 204 : 201, "", { ETag: this.etag({ path, node, folder: false }) });
  }

  private makeFolder(exchange: Exchange, path: string, resource: Resource | null): void {
    if (resource) throw new VaultError("Already exists", 405);
    if ((exchange.header("content-length") ?? "0") !== "0" || exchange.header("transfer-encoding")) throw new VaultError("MKCOL takes no body", 415);
    this.requireParent(path);
    this.locks.guard(path, this.tokens(exchange, path), { membership: true });
    this.services.changes.createFolder(path);
    exchange.send(201);
  }

  private delete(exchange: Exchange, resource: Resource): void {
    const { path, node, folder } = resource;
    if (folder && (exchange.header("depth") ?? "infinity").toLowerCase() !== "infinity") throw new VaultError("Invalid Depth header", 400);
    this.checkConditions(exchange, resource);
    this.locks.guard(path, this.tokens(exchange, path), { contents: true, membership: true });
    if (node) this.services.changes.remove(node.id, true);
    this.locks.forget(path);
    exchange.send(204);
  }

  private transfer(exchange: Exchange, source: Resource, isMove: boolean): void {
    const header = exchange.header("destination"), depth = (exchange.header("depth") ?? "infinity").toLowerCase();
    if (!header) throw new VaultError("Missing Destination header", 400);
    if (depth !== "infinity" && (isMove ? source.folder : depth !== "0")) throw new VaultError("Invalid Depth header", 400);
    const path = this.localPath(exchange, header);
    if (path === null) throw new VaultError("The destination is on another server", 502);
    const target = this.find(path), { changes } = this.services;
    if (path === source.path || path.startsWith(`${source.path}/`) || source.path.startsWith(path === "/" ? "/" : `${path}/`)) {
      throw new VaultError("Source and destination overlap", 403);
    }
    this.requireParent(path);
    this.checkConditions(exchange, source);
    const tokens = this.tokens(exchange, source.path);
    const isSystemFile = target !== null && !target.node;
    if (target?.node && exchange.header("overwrite")?.trim().toUpperCase() === "F") throw new VaultError("The destination already exists", 412);
    if (isMove) this.locks.guard(source.path, tokens, { contents: true, membership: true });
    this.locks.guard(path, tokens, { contents: true, membership: !target });
    if (isMove && isSystemFile && source.node) throw new VaultError("This name is reserved for operating system files", 403);

    if (source.node && !isSystemFile) {
      const { parent, name } = splitPath(path);
      if (isMove) changes.relocate(source.node.id, changes.byPath(parent)!.id, name, { overwrite: true });
      else changes.copy(source.node.id, path, { deep: depth !== "0" });
      this.locks.forget(path, { itself: false });
    }
    if (isMove) this.locks.forget(source.path);
    exchange.send(target?.node ? 204 : 201);
  }

  // --- Locks and properties ----------------------------------------------

  private async lock(exchange: Exchange, path: string): Promise<void> {
    const body = await this.xml(exchange), resource = this.find(path), seconds = lockSeconds(exchange.header("timeout"));
    const answer = (status: number, token?: string) => exchange.send(status,
      `<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery>${this.lockDiscovery(this.locks.on(path))}</D:lockdiscovery></D:prop>`,
      { ...XML_TYPE, ...(token ? { "Lock-Token": `<${token}>` } : {}) });
    const tokens = this.tokens(exchange, path);
    if (!body) {
      this.locks.refresh(path, tokens, seconds);
      return answer(200);
    }
    const scope = child(body, "lockscope"), shared = Boolean(child(scope, "shared")), depth = (exchange.header("depth") ?? "infinity").toLowerCase();
    if (body.ns !== "DAV:" || body.name !== "lockinfo" || !child(child(body, "locktype"), "write") || (!shared && !child(scope, "exclusive"))) throw new VaultError("Invalid lockinfo", 400);
    if (depth !== "0" && depth !== "infinity") throw new VaultError("Invalid Depth header", 400);
    this.checkConditions(exchange, resource);
    if (!resource) {
      this.requireParent(path);
      this.locks.guard(path, tokens, { membership: true });
    }
    const owner = child(body, "owner");
    const lock = this.locks.create(path, { shared, deep: depth === "infinity" && Boolean(resource?.folder), owner: owner ? renderXml(owner) : "" }, seconds);
    if (!resource) {
      // Locking a free name reserves it, by creating an empty file.
      const { parent, name } = splitPath(path);
      try {
        await this.services.uploads.upload({ size: 0, read: async (_, into) => into }, parent, name, DEFAULT_TYPE, { expected: null });
      } catch (error) {
        this.locks.release(lock.token);
        throw error;
      }
    }
    answer(resource ? 200 : 201, lock.token);
  }

  private unlock(exchange: Exchange, path: string): void {
    const token = /^\s*<([^>]+)>\s*$/.exec(exchange.header("lock-token") ?? "")?.[1];
    if (!token) throw new VaultError("Missing Lock-Token header", 400);
    if (!this.locks.holds(path, token)) throw new VaultError("No such lock", 409);
    this.locks.release(token);
    exchange.send(204);
  }

  /** Only the modification time can be set. Either all changes are made or none. */
  private async patchProperties(exchange: Exchange, path: string): Promise<void> {
    const body = await this.xml(exchange), resource = found(this.find(path));
    if (body?.ns !== "DAV:" || body.name !== "propertyupdate") throw new VaultError("Expected a propertyupdate element", 400);
    this.checkConditions(exchange, resource);
    this.locks.guard(path, this.tokens(exchange, path));
    const changes = elements(body).filter(({ ns }) => ns === "DAV:").flatMap((action) => {
      const prop = child(action, "prop");
      return (prop ? elements(prop) : []).map((element) => {
        const time = action.name === "set" && element.ns === "DAV:" && element.name === "getlastmodified" ? Date.parse(textOf(element)) : NaN;
        return { element, time };
      });
    });
    const refused = changes.some(({ time }) => Number.isNaN(time));
    if (!refused && resource.node) for (const { time } of changes) this.services.changes.setModified(resource.node.id, time);
    const stats = changes.map(({ element, time }) => `<D:propstat><D:prop>${renderXml(element, "")}</D:prop><D:status>HTTP/1.1 ${
      Number.isNaN(time) ? "403 Forbidden" : refused ? "424 Failed Dependency" : "200 OK"}</D:status></D:propstat>`);
    exchange.send(207, multistatus(`<D:response><D:href>${this.href(resource)}</D:href>${stats.join("")}</D:response>`), XML_TYPE);
  }
}
