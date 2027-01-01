/** WebDAV for Finder, Windows and rclone: finding and reading files. webdav-write.ts holds what changes them. */
import type { Services } from "./app";
import { DavAuth } from "./digest";
import { VaultError } from "./errors";
import { type Exchange, parseRange } from "./http";
import { type Lock, Locks } from "./locks";
import { isMetadataFile, type Node, publicPath, splitPath, timeOf } from "./tree";
import { type Element, elements, escapeXml, parseXml, renderXml } from "./xml";

const XML_LIMIT = 1024 * 1024;
const SYSTEM_FOLDERS = new Set([".Spotlight-V100", ".Trashes", ".fseventsd"]);
const isSystemName = (path: string) => isMetadataFile(splitPath(path).name) || SYSTEM_FOLDERS.has(splitPath(path).name);

/** `node` is null for the files that operating systems leave everywhere: those seem to exist, empty, but are never stored. */
export interface Resource {
  path: string;
  node: Node | null;
  folder: boolean;
}

export type DavHandler = (exchange: Exchange, path: string, resource: Resource | null) => void | Promise<void>;
const COMMON = ["OPTIONS", "HEAD", "GET", "PROPFIND", "PROPPATCH", "DELETE", "COPY", "MOVE", "LOCK", "UNLOCK"];

export const multistatus = (responses: string) => `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${responses}</D:multistatus>`;
export const XML_TYPE = { "Content-Type": "application/xml; charset=utf-8" };
export const found = <T>(resource: T | null): T => {
  if (!resource) throw new VaultError("Not Found", 404);
  return resource;
};

export class WebDav {
  readonly locks = new Locks();
  private readonly handlers: Record<string, DavHandler>;
  private readonly auth: DavAuth;

  /** `mount` is the path in front of the vault's own paths, without a slash at the end. */
  constructor(protected readonly services: Services, readonly mount: string) {
    this.auth = new DavAuth(services.settings.webdav);
    this.handlers = this.methods();
  }

  protected methods(): Record<string, DavHandler> {
    return {
      OPTIONS: (exchange, _, resource) => {
        const allow = !resource ? ["OPTIONS", "PUT", "MKCOL", "LOCK"] : resource.folder ? COMMON : [...COMMON, "PUT"];
        exchange.send(200, "", { Allow: allow.join(", "), DAV: "1,2", "MS-Author-Via": "DAV", "Accept-Ranges": "bytes" });
      },
      GET: (exchange, _, resource) => this.read(exchange, found(resource)),
      HEAD: (exchange, _, resource) => this.read(exchange, found(resource)),
      PROPFIND: (exchange, _, resource) => this.propfind(exchange, found(resource)),
    };
  }

  serves(path: string): boolean {
    return path === this.mount || path.startsWith(`${this.mount}/`);
  }

  async handle(exchange: Exchange): Promise<void> {
    this.auth.require(exchange);
    const handler = this.handlers[exchange.method];
    if (!handler) throw new VaultError("Method Not Allowed", 405, { Allow: Object.keys(this.handlers).join(", ") });
    const path = publicPath(exchange.path.slice(this.mount.length));
    await handler(exchange, path, this.find(path));
  }

  find(path: string): Resource | null {
    if (isSystemName(path)) return { path, node: null, folder: false };
    const node = this.services.tree.byPath(path);
    return node && !node.is_trash ? { path, node, folder: Boolean(node.is_directory) } : null;
  }

  async xml(exchange: Exchange): Promise<Element | null> {
    const text = await exchange.text(XML_LIMIT);
    return text.trim() ? parseXml(text) : null;
  }

  href({ path, folder }: Pick<Resource, "path" | "folder">): string {
    return escapeXml(`${this.mount}${path.split("/").map(encodeURIComponent).join("/")}${folder && path !== "/" ? "/" : ""}`);
  }

  etag({ node }: Resource): string {
    return node ? `"${node.id}-${node.revision}-${node.sha256_hash ?? node.size}"` : '"system"';
  }

  // --- Reading -----------------------------------------------------------

  private async read(exchange: Exchange, resource: Resource): Promise<void> {
    const { node } = resource;
    if (resource.folder) {
      const names = this.services.tree.list(node!).filter((item) => !isSystemName(item.path)).map((item) => `${item.name}${item.is_directory ? "/" : ""}\n`);
      return exchange.send(200, names.join(""), { "Content-Type": "text/plain; charset=utf-8" });
    }
    this.checkConditions(exchange, resource);
    const size = node?.size ?? 0, etag = this.etag(resource), modified = node ? timeOf(node.updated_at) : Date.now();
    const headers: Record<string, string> = {
      ETag: etag, "Last-Modified": new Date(modified).toUTCString(), "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'",
    };
    const known = exchange.header("if-none-match"), since = exchange.header("if-modified-since");
    if (known !== undefined ? matches(known, etag) : since !== undefined && Math.floor(modified / 1000) * 1000 <= Date.parse(since)) return exchange.send(304, "", headers);

    const condition = exchange.header("if-range");
    const range = parseRange(condition && condition !== etag && condition !== headers["Last-Modified"] ? undefined : exchange.header("range"), size);
    const [first, last] = range ?? [0, size - 1], type = node?.mime_type ?? "";
    Object.assign(headers, { "Content-Type": /^[\x20-\x7e]+$/.test(type) ? type : "application/octet-stream", "Content-Length": String(last - first + 1) });
    if (range) headers["Content-Range"] = `bytes ${first}-${last}/${size}`;
    if (exchange.method === "HEAD" || !size) {
      exchange.response.writeHead(range ? 206 : 200, headers);
      return void exchange.response.end();
    }
    using file = this.services.reader.open(node!.id, node!.revision);
    await exchange.stream(range ? 206 : 200, headers, this.services.reader.range(file, first, last, exchange.signal));
  }

  /** If-Match and its relatives, for reads and writes alike. */
  checkConditions(exchange: Exchange, resource: Resource | null): void {
    const match = exchange.header("if-match"), unmodified = exchange.header("if-unmodified-since"), none = exchange.header("if-none-match");
    const etag = resource ? this.etag(resource) : null, isRead = exchange.method === "GET" || exchange.method === "HEAD";
    const failed = (match !== undefined && (etag === null || !matches(match, etag)))
      || (match === undefined && unmodified !== undefined && resource?.node && Math.floor(timeOf(resource.node.updated_at) / 1000) * 1000 > Date.parse(unmodified))
      || (!isRead && none !== undefined && etag !== null && matches(none, etag));
    if (failed) throw new VaultError("Precondition Failed", 412);
  }

  // --- Properties --------------------------------------------------------

  lockDiscovery(locks: Lock[]): string {
    return locks.map(({ token, path, shared, deep, owner, expires }) => `<D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:${shared ? "shared" : "exclusive"}/></D:lockscope>`
      + `<D:depth>${deep ? "infinity" : "0"}</D:depth>${owner}<D:timeout>Second-${Math.ceil((expires - Date.now()) / 1000)}</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken>`
      + `<D:lockroot><D:href>${this.href({ path, folder: false })}</D:href></D:lockroot></D:activelock>`).join("");
  }

  /** Every property of a resource, as inner XML. */
  private properties(resource: Resource): Record<string, string> {
    const { path, node, folder } = resource, now = Date.now();
    const entry = (scope: string) => `<D:lockentry><D:lockscope><D:${scope}/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>`;
    return {
      displayname: escapeXml(splitPath(path).name || "/"), resourcetype: folder ? "<D:collection/>" : "",
      creationdate: new Date(node ? timeOf(node.created_at) : now).toISOString().replace(/\.\d+Z$/, "Z"), getlastmodified: new Date(node ? timeOf(node.updated_at) : now).toUTCString(),
      ...(folder ? {} : { getcontentlength: String(node?.size ?? 0), getcontenttype: escapeXml(node?.mime_type ?? "application/octet-stream"), getetag: escapeXml(this.etag(resource)) }),
      supportedlock: entry("exclusive") + entry("shared"), lockdiscovery: this.lockDiscovery(this.locks.on(path)),
    };
  }

  private async propfind(exchange: Exchange, resource: Resource): Promise<void> {
    const depth = (exchange.header("depth") ?? "infinity").toLowerCase();
    if (!["0", "1", "infinity"].includes(depth)) throw new VaultError("Invalid Depth header", 400);
    const body = await this.xml(exchange);
    if (body && (body.ns !== "DAV:" || body.name !== "propfind")) throw new VaultError("Expected a propfind element", 400);
    const request = body ? elements(body).find(({ ns, name }) => ns === "DAV:" && ["prop", "propname", "allprop"].includes(name)) : undefined;
    const wanted = request?.name === "prop" ? elements(request) : null, namesOnly = request?.name === "propname";

    const describe = (item: Resource): string => {
      const all = this.properties(item), isKnown = ({ ns, name }: Element) => ns === "DAV:" && name in all;
      const render = (name: string) => renderXml({ ns: "DAV:", name, children: [] }, namesOnly ? "" : all[name]);
      const present = (wanted?.filter(isKnown).map(({ name }) => name) ?? Object.keys(all)).map(render).join("");
      const missing = wanted?.filter((element) => !isKnown(element)).map((element) => renderXml(element, "")).join("") ?? "";
      const block = (props: string, status: string) => `<D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>`;
      return `<D:response><D:href>${this.href(item)}</D:href>${present || !missing ? block(present, "200 OK") : ""}${missing ? block(missing, "404 Not Found") : ""}</D:response>`;
    };
    if (depth !== "infinity") {
      const inside = depth === "1" ? this.members(resource) : [];
      return exchange.send(207, multistatus([resource, ...inside].map(describe).join("")), XML_TYPE);
    }
    // The whole tree may be too much to hold, so it goes out folder by folder.
    const [start, end] = multistatus("\n\n").split("\n\n") as [string, string];
    const members = (item: Resource) => this.members(item);
    await exchange.stream(207, XML_TYPE, (async function* () {
      yield Buffer.from(start + describe(resource));
      const folders = [resource];
      for (const folder of folders) {
        const inside = members(folder);
        folders.push(...inside.filter((item) => item.folder));
        if (inside.length) yield Buffer.from(inside.map(describe).join(""));
      }
      yield Buffer.from(end);
    })());
  }

  private members({ node, folder }: Resource): Resource[] {
    if (!folder) return [];
    return this.services.tree.list(node!).filter((item) => !isSystemName(item.path)).map((item) => ({ path: item.path, node: item, folder: Boolean(item.is_directory) }));
  }
}

const matches = (header: string, etag: string) => header.trim() === "*" || header.split(",").some((item) => item.trim().replace(/^W\//, "") === etag);
