/** Listing, search and system information. Nothing here changes the vault. */
import type { Services } from "./app";
import { VaultError } from "./errors";
import { InvalidRequest } from "./http";
import { flagParam, integerParam, type Router } from "./router";
import { describe, isMetadataFile, publicPath } from "./tree";

export function addReadRoutes(router: Router, { tree, settings, keys, state }: Services): void {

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

  router.on("GET", "/api/system/health", (exchange) => {
    tree.byId(1); // Fails if the database is gone.
    exchange.json({ status: state.online ? "ok" : "degraded", service: "telegram-nas", telegram: state.online }, state.online ? 200 : 503);
  });

  router.on("GET", "/api/system/stats", (exchange) => {
    const oversized = tree.oversizedChunks(), { webdav, watcher } = settings;
    exchange.json({
      status: state.online && !oversized && !state.maintenanceError ? "online" : "degraded",
      uptime_seconds: Math.floor(process.uptime()), storage: tree.stats(),
      config: {
        chunk_size_mb: settings.chunkBytes / 1024 ** 2, encryption_mode: keys.mode, pbkdf2_iterations: keys.iterations, mock_storage: settings.telegram.mock,
        legacy_oversized_chunks: oversized, maintenance_error: state.maintenanceError,
        webdav_url: !webdav.enabled ? null : webdav.standalone ? `http://127.0.0.1:${webdav.port}` : webdav.mount,
        webdav_enabled: webdav.enabled, webdav_port: webdav.port, webdav_mount_path: webdav.mount, webdav_standalone_port: webdav.standalone,
        watcher_enabled: watcher.enabled, sync_folder: watcher.shown,
      },
    });
  });
}
