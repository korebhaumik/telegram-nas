/** Changes to the tree, and uploads from the dashboard. */
import type { Services } from "./app";
import { readUploadForm } from "./form";
import { flagParam, integerParam, JsonBody, type Router } from "./router";
import type { Session } from "./sessions";
import { describe } from "./tree";

export function addTreeRoutes(router: Router, { changes }: Services): void {
  const id = (params: Record<string, string>) => integerParam("path", "node_id", params.node_id);

  router.on("POST", "/api/files/mkdir", async (exchange) => {
    const body = await JsonBody.read(exchange);
    exchange.json({ status: "success", node: describe(changes.createFolder(body.text("path"))) });
  });
  router.on("POST", "/api/files/rename", async (exchange) => {
    const body = await JsonBody.read(exchange);
    exchange.json({ status: "success", node: describe(changes.rename(body.integer("node_id"), body.text("new_name"))) });
  });
  router.on("POST", "/api/files/move", async (exchange) => {
    const body = await JsonBody.read(exchange);
    exchange.json({ status: "success", node: describe(changes.move(body.integer("node_id"), body.integer("target_dir_id"))) });
  });
  router.on("DELETE", "/api/files/{node_id}", (exchange, params) => {
    const node = id(params), permanent = flagParam(exchange.query, "permanent");
    changes.remove(node, permanent);
    exchange.json({ status: "success", permanent, remote_cleanup: permanent ? "queued" : null });
  });
  router.on("POST", "/api/files/restore/{node_id}", (exchange, params) => {
    changes.restore(id(params));
    exchange.json({ status: "success" });
  });
}

export function addUploadRoutes(router: Router, { uploads, sessions, settings }: Services): void {
  const view = ({ upload_id, state, size, received, error, node }: Session) => ({ upload_id, state, size, received, error, node, part_size: settings.uploadPartBytes });

  router.on("POST", "/api/files/upload", async (exchange) => {
    await using form = await readUploadForm(exchange);
    const id = form.fields.get("upload_id");
    const node = await uploads.upload(form.file, form.fields.get("parent_path") ?? "/", form.name, form.type, id ? { id } : {});
    exchange.json({ status: "success", node: describe(node) });
  });
  router.on("POST", "/api/files/uploads", async (exchange) => {
    const body = await JsonBody.read(exchange);
    const id = body.text("upload_id"), name = body.text("filename"), size = body.integer("size");
    exchange.json(view(await sessions.create(id, body.text("parent_path", "/"), name, size, body.text("mime_type", "application/octet-stream"))));
  });
  router.on("GET", "/api/files/uploads/{upload_id}", async (exchange, { upload_id }) => exchange.json(view(await sessions.get(upload_id!))));
  router.on("PUT", "/api/files/uploads/{upload_id}", async (exchange, { upload_id }) => {
    const offset = integerParam("query", "offset", exchange.query.get("offset"), { minimum: 0 });
    exchange.json({ upload_id, received: await sessions.append(upload_id!, offset, exchange.body()) });
  });
  router.on("POST", "/api/files/uploads/{upload_id}/complete", async (exchange, { upload_id }) => exchange.json(view(await sessions.complete(upload_id!)), 202));
  router.on("DELETE", "/api/files/uploads/{upload_id}", async (exchange, { upload_id }) => {
    const cancelled = uploads.cancel(upload_id!);
    await sessions.discard(upload_id!);
    exchange.json({ status: cancelled ? "cancelled" : "not_pending" });
  });
}
