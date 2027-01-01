/** Listing, search, downloads and system information. Nothing here changes the vault. */
import { createHash } from "node:crypto";
import type { Services } from "./app";
import type { Bytes } from "./crypto";
import { VaultError } from "./errors";
import { type Exchange, InvalidRequest, parseRange } from "./http";
import type { OpenFile } from "./reads";
import { flagParam, integerParam, type Router } from "./router";
import { describe, isMetadataFile, publicPath } from "./tree";
import { servedType } from "./types";

/** These can run scripts, so they are never shown with the engine's own origin. */
const ACTIVE_TYPES = ["text/html", "image/svg+xml", "application/xhtml+xml"];

export function addReadRoutes(router: Router, services: Services): void {
  const { tree, reader, settings, cache, keys, state } = services;

  router.on("GET", "/api/files", (exchange) => {
    const { query } = exchange, id = query.get("parent_id");
    const trash = flagParam(query, "trash"), hidden = flagParam(query, "include_hidden");
    const folder = tree.requireFolder(id !== null ? tree.byId(integerParam("query", "parent_id", id)) : tree.byPath(publicPath(query.get("path") || "/")));
    const items = (trash ? tree.trash() : tree.list(folder)).filter((node) => hidden || !isMetadataFile(node.name));
    exchange.json({ current: describe(folder), breadcrumbs: tree.breadcrumbs(folder), items: items.map(describe) });
  });

  router.on("GET", "/api/files/trash/{node_id}", (exchange, params) => {
    const folder = tree.byId(integerParam("path", "node_id", params.node_id));
    if (!folder?.is_trash || !folder.is_directory) throw new VaultError("Trashed directory not found", 404);
    exchange.json({ current: describe(folder), items: tree.children(folder).filter((node) => node.is_trash).map(describe) });
  });

  router.on("GET", "/api/files/search", (exchange) => {
    const { query } = exchange, text = query.get("q");
    if (text === null) throw new InvalidRequest(["query", "q"], "Field required");
    const hidden = flagParam(query, "include_hidden");
    exchange.json({ results: tree.search(text, flagParam(query, "trash")).filter((node) => hidden || !isMetadataFile(node.name)).map(describe) });
  });

  const send = (inline: (exchange: Exchange) => boolean) => async (exchange: Exchange, params: Record<string, string>) => {
    const id = integerParam("path", "node_id", params.node_id), shown = inline(exchange), revision = exchange.query.get("revision");
    if (revision !== null && !/^\d{1,20}$/.test(revision)) throw new VaultError("Invalid revision", 400);
    using file = reader.open(id, revision === null ? undefined : Number(revision));
    await sendFile(exchange, services, file, shown);
  };
  router.on("GET|HEAD", "/api/files/download/{node_id}", send((exchange) => flagParam(exchange.query, "inline")));
  router.on("GET|HEAD", "/api/files/stream/{node_id}", send(() => true));

  router.on("GET", "/api/system/health", (exchange) => {
    tree.byId(1); // Fails if the database is gone.
    exchange.json({ status: state.online ? "ok" : "degraded", service: "telegram-nas", telegram: state.online }, state.online ? 200 : 503);
  });

  router.on("GET", "/api/system/stats", (exchange) => {
    const oversized = tree.oversizedChunks(), { webdav, watcher } = settings;
    exchange.json({
      status: state.online && !oversized && !state.maintenanceError ? "online" : "degraded",
      uptime_seconds: Math.floor(process.uptime()), storage: tree.stats(), cache: cache.stats(),
      config: {
        chunk_size_mb: settings.chunkBytes / 1024 ** 2, encryption_mode: keys.mode, pbkdf2_iterations: keys.iterations, mock_storage: settings.telegram.mock,
        legacy_oversized_chunks: oversized, maintenance_error: state.maintenanceError,
        webdav_url: !webdav.enabled ? null : webdav.standalone ? `http://127.0.0.1:${webdav.port}` : webdav.mount,
        webdav_enabled: webdav.enabled, webdav_port: webdav.port, webdav_mount_path: webdav.mount, webdav_standalone_port: webdav.standalone,
        watcher_enabled: watcher.enabled, sync_folder: watcher.shown,
      },
    });
  });

  router.on("POST", "/api/system/cache/clear", async (exchange) => {
    if (settings.telegram.hosted && tree.oversizedChunks()) {
      throw new VaultError("Legacy oversized chunks exist. Preserve the cache and run offline audit/rechunk before clearing it.");
    }
    await cache.clear();
    exchange.json({ status: "success", message: "Chunk cache cleared" });
  });
}

const encodeName = (name: string) => encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

async function sendFile(exchange: Exchange, { reader }: Services, file: OpenFile, inline: boolean): Promise<void> {
  const { node } = file;
  const etag = `"${node.id}-${node.revision}-${node.sha256_hash ?? node.size}"`, condition = exchange.header("if-range");
  const range = parseRange(condition && condition !== etag ? undefined : exchange.header("range"), node.size);
  const [first, last] = range ?? [0, node.size - 1];
  const type = servedType(node.mime_type, node.name), active = ACTIVE_TYPES.includes(type.split(";")[0]!.trim().toLowerCase());
  const headers: Record<string, string> = {
    "Content-Type": type.startsWith("text/") && !/charset=/i.test(type) ? `${type}; charset=utf-8` : type, "Content-Length": String(last - first + 1), "Accept-Ranges": "bytes", ETag: etag,
    "Content-Disposition": `${inline && !active ? "inline" : "attachment"}; filename="${node.name.replace(/[^\x20-\x7e]|["\\]/gu, "_")}"; filename*=UTF-8''${encodeName(node.name)}`,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'", "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
    ...(range ? { "Content-Range": `bytes ${first}-${last}/${node.size}` } : {}),
  };
  const status = range ? 206 : 200;
  if (exchange.method === "HEAD" || !node.size) {
    exchange.response.writeHead(status, headers);
    return void exchange.response.end();
  }
  const pieces = reader.range(file, first, last, exchange.signal);
  await exchange.stream(status, headers, range || !node.sha256_hash ? pieces : checked(pieces, node.size, node.sha256_hash));
}

/** Holds back the last piece until the whole file's hash is right. */
async function* checked(pieces: AsyncIterable<Bytes>, size: number, expected: string): AsyncGenerator<Bytes> {
  const digest = createHash("sha256");
  let sent = 0;
  for await (const piece of pieces) {
    digest.update(piece);
    sent += piece.length;
    if (sent === size && digest.digest("hex") !== expected) throw new VaultError("Overall file integrity verification failed", 422);
    yield piece;
  }
}
