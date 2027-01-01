/** Puts the engine together: the vault, its services, and the HTTP server in front of them. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ProxyTrust } from "./addresses";
import { applyCors, Auth } from "./auth";
import { Cache } from "./cache";
import { Changes } from "./changes";
import { Cleanup } from "./cleanup";
import type { VaultKeys } from "./crypto";
import type { Store, Vault } from "./db";
import { messageOf, VaultError } from "./errors";
import { Exchange, InvalidRequest } from "./http";
import { log } from "./log";
import { Reader } from "./reads";
import { Router } from "./router";
import { addReadRoutes } from "./routes-read";
import { addTreeRoutes, addUploadRoutes } from "./routes-write";
import { Sessions } from "./sessions";
import type { Settings } from "./settings";
import { Dashboard } from "./static";
import { Telegram, TelegramError } from "./telegram";
import { Uploads } from "./uploads";
import type { WebDav } from "./webdav";
import { WritableDav } from "./webdav-write";

export interface Services {
  settings: Settings;
  store: Store;
  keys: VaultKeys;
  tree: Changes;
  changes: Changes;
  uploads: Uploads;
  sessions: Sessions;
  cleanup: Cleanup;
  telegram: Telegram;
  cache: Cache;
  reader: Reader;
  state: { online: boolean; maintenanceError: string | null };
}

export function createServices(settings: Settings, { store, keys }: Vault): Services {
  const changes = new Changes(store), telegram = new Telegram(settings);
  const cache = new Cache(settings.cacheDir, settings.cacheMaxBytes, settings.telegram.hosted);
  const uploads = new Uploads(store, changes, keys, telegram, cache, settings.chunkBytes, settings.maxConcurrentUploads);
  return {
    settings, store, keys, tree: changes, changes, telegram, cache, uploads, reader: new Reader(store, changes, keys, telegram, cache),
    sessions: new Sessions(settings.vaultDir, uploads, settings.uploadPartMaxBytes), cleanup: new Cleanup(store, telegram, cache), state: { online: false, maintenanceError: null },
  };
}

type Handler = (exchange: Exchange) => Promise<void>;

export async function checkTelegram({ telegram, state }: Services): Promise<void> {
  try {
    await telegram.verify();
    state.online = true;
  } catch (error) {
    state.online = false;
    if (error instanceof TelegramError && error.kind === "auth") log.error("TELEGRAM_BOT_TOKEN is invalid or revoked. Uploads and uncached downloads will fail until it is corrected.");
    else log.warn(`Telegram dependency check failed: ${messageOf(error)}`);
  }
}

/** Turns whatever went wrong into the answer a client should see. Details that only the log needs stay there. */
function answerError(exchange: Exchange, error: unknown): void {
  if (exchange.response.destroyed) return;
  const known = error instanceof TelegramError ? error.answer : error;
  if (error instanceof TelegramError) log.warn(messageOf(error));
  if (known instanceof InvalidRequest) return exchange.json({ detail: [{ type: "invalid", loc: known.where, msg: known.message }] }, 422);
  if (known instanceof VaultError) {
    // A refused range has no body, as the Python engine answers it.
    return known.status === 416 ? exchange.send(416, "", known.headers) : exchange.json({ detail: known.message }, known.status, known.headers);
  }
  log.error(`${exchange.method} ${exchange.path} failed: ${error instanceof Error ? error.stack : String(error)}`);
  exchange.json({ detail: "Internal Server Error" }, 500);
}

export class App {
  private readonly servers: Server[] = [];
  private readonly running = new Set<Promise<void>>();
  private readonly proxies: ProxyTrust;

  constructor(private readonly services: Services) {
    this.proxies = new ProxyTrust(services.settings.trustedProxies);
  }

  async listen(): Promise<void> {
    const { settings } = this.services;
    const auth = new Auth(settings), dashboard = new Dashboard(settings.homeDir), api = new Router();
    api.on("POST", "/api/auth/session", (exchange) => exchange.json(auth.session()));
    addReadRoutes(api, this.services);
    addTreeRoutes(api, this.services);
    addUploadRoutes(api, this.services);

    const { webdav } = settings;
    const dav: WebDav | null = webdav.enabled ? new WritableDav(this.services, webdav.mount.replace(/\/+$/, "")) : null;
    if (webdav.enabled && webdav.standalone) {
      const standalone = new WritableDav(this.services, "");
      await this.serve("127.0.0.1", webdav.port, (exchange) => standalone.handle(exchange)).catch((error) => log.error(`Failed to start standalone WebDAV: ${messageOf(error)}`));
    }

    await this.serve(settings.host, settings.port, async (exchange) => {
      const isApi = exchange.path === "/api" || exchange.path.startsWith("/api/");
      if (applyCors(exchange, settings, auth)) return;
      if (isApi) {
        if (exchange.method !== "OPTIONS") auth.require(exchange);
        return api.handle(exchange);
      }
      if (dav?.serves(exchange.path)) return dav.handle(exchange);
      if (!(await dashboard.serve(exchange))) throw new VaultError("Not Found", 404);
    });
  }

  private async serve(host: string, port: number, handler: Handler): Promise<void> {
    const server = createServer((request, response) => {
      const work = this.handle(request, response, handler).finally(() => this.running.delete(work));
      this.running.add(work);
    });
    server.requestTimeout = 0; // A large upload over a slow line takes as long as it takes.
    await new Promise<void>((ready, fail) => server.once("error", fail).listen(port, host, ready));
    this.servers.push(server);
  }

  private async handle(request: IncomingMessage, response: ServerResponse, handler: Handler): Promise<void> {
    const exchange = new Exchange(request, response, this.proxies);
    response.on("error", () => {}); // The client went away; the signal has already said so.
    response.on("finish", () => log.info(`${exchange.client} "${exchange.method} ${request.url}" ${response.statusCode}`));
    try {
      await handler(exchange);
    } catch (error) {
      answerError(exchange, error);
    }
  }

  /** Lets running requests finish for a few seconds, then ends them. */
  async close(): Promise<void> {
    for (const server of this.servers) server.close();
    for (const server of this.servers) server.closeIdleConnections();
    const settled = () => Promise.allSettled([...this.running]);
    await Promise.race([settled(), Bun.sleep(5000)]);
    for (const server of this.servers) server.closeAllConnections();
    await Promise.race([settled(), Bun.sleep(3000)]);
  }
}
