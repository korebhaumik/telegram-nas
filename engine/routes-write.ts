/** Changes to the tree from the dashboard. */
import type { Services } from "./app";
import { flagParam, integerParam, JsonBody, type Router } from "./router";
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
