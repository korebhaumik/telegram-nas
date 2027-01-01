/** Who may use the API: passwords, short-lived sessions, trusted origins and host names. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { parseAddress } from "./addresses";
import { VaultError } from "./errors";
import type { Exchange } from "./http";
import type { Settings } from "./settings";
import { LoginThrottle } from "./throttle";

const SESSION_SECONDS = 8 * 3600;
const CHALLENGE = { "WWW-Authenticate": 'Basic realm="Telegram NAS", charset="UTF-8"' };

/** Compares without revealing, through timing, how much was right. */
export const sameText = (a: string, b: string): boolean => {
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(a), digest(b));
};

/** The name and password of a Basic header; null if it is another scheme, undefined if it is malformed. */
export function parseBasic(header: string): { username: string; password: string } | null | undefined {
  const match = /^basic(?:\s+(.*))?$/i.exec(header.trim());
  if (!match) return null;
  const encoded = match[1] ?? "";
  if (!encoded || encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "base64"));
    const at = text.indexOf(":");
    return at < 0 ? undefined : { username: text.slice(0, at), password: text.slice(at + 1) };
  } catch {
    return undefined;
  }
}

export class Auth {
  readonly logins = new LoginThrottle("web");
  /** New on every start, so a restart ends all sessions. */
  private readonly secret: Buffer;

  constructor(private readonly settings: Settings) {
    this.secret = createHash("sha256").update(`${settings.web.username}\0${settings.web.password}`).update(randomBytes(32)).digest();
  }

  session() {
    return { access_token: this.issue("session"), media_token: this.issue("media"), expires_in: SESSION_SECONDS };
  }

  private sign(payload: string): string {
    return createHmac("sha256", this.secret).update(payload).digest("hex");
  }

  private issue(scope: string): string {
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS, scope })).toString("base64url");
    return `${payload}.${this.sign(payload)}`;
  }

  private accepts(token: string, scope: string): boolean {
    const at = token.indexOf("."), payload = token.slice(0, at);
    if (at < 0 || !sameText(token.slice(at + 1), this.sign(payload))) return false;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as { exp: number; scope: string };
    return data.exp > Date.now() / 1000 && data.scope === scope;
  }

  configuredOrigin(origin: string): boolean {
    return this.settings.corsOrigins.includes(origin) || Boolean(this.settings.corsPattern?.test(origin));
  }

  /** A hostile page can point its own domain here (DNS rebinding), but not an IP address or localhost. */
  private trustedHost(host: string): boolean {
    const name = /^(?:\[([^\]/?#@]+)\]|([^:[\]/?#@\s]+))(?::\d*)?$/.exec(host);
    if (!name) return false;
    const plain = (name[1] ?? name[2]!).toLowerCase();
    if (plain === "localhost" || plain.endsWith(".localhost") || parseAddress(plain)) return true;
    return ["http", "https"].some((scheme) => this.configuredOrigin(`${scheme}://${host}`));
  }

  /** Throws unless this API request may go on. Runs before any of its body is read. */
  require(exchange: Exchange): void {
    const { method, path, client } = exchange, { web } = this.settings;
    const header = exchange.header("authorization") ?? "", isPublic = method === "GET" && path === "/api/system/health";
    // Only passwords can be guessed: sessions keep working while a client is blocked.
    const passwordAttempt = web.auth && /^basic/i.test(header);
    if (passwordAttempt) this.logins.check(client);
    try {
      this.decide(exchange, header, isPublic);
    } catch (error) {
      if (passwordAttempt && error instanceof VaultError && error.status === 401) this.logins.fail(client);
      throw error;
    }
  }

  private decide(exchange: Exchange, header: string, isPublic: boolean): void {
    const { web } = this.settings, { method, path, query, request } = exchange;
    const login = web.auth && !isPublic ? parseBasic(header) : null;
    if (login === undefined) throw new VaultError("Invalid Basic credentials", 401, CHALLENGE);

    const host = request.headers.host ?? "";
    if (!web.auth) {
      if (![host, ...exchange.headers("x-forwarded-host")].every((name) => this.trustedHost(name))) {
        throw new VaultError("Untrusted host name. Use localhost or an IP address, add this address to CORS_ORIGINS, or set WEB_AUTH_ENABLED=true", 403);
      }
    }
    const origin = request.headers.origin;
    if (origin && !["GET", "HEAD", "OPTIONS"].includes(method) && origin.replace(/\/+$/, "") !== `${exchange.scheme}://${host}` && !this.configuredOrigin(origin)) {
      throw new VaultError("Untrusted request origin", 403);
    }
    if (!web.auth || isPublic) return;

    const media = query.get("access_token");
    if (media && (method === "GET" || method === "HEAD") && /^\/api\/files\/(download|stream)\//.test(path) && this.accepts(media, "media")) return;
    const bearer = /^bearer\s+(.*)$/i.exec(header)?.[1]?.trim();
    if (bearer && this.accepts(bearer, "session")) return;
    if (login) {
      const name = sameText(login.username, web.username), password = sameText(login.password, web.password);
      if (name && password) return;
    }
    throw new VaultError("Authentication required", 401, CHALLENGE);
  }
}

/** Lets configured dashboards on other addresses use the API. Returns true if it answered a preflight. */
export function applyCors(exchange: Exchange, settings: Settings, auth: Auth): boolean {
  const origin = exchange.header("origin");
  if (!origin) return false;
  const { response } = exchange;
  const allowed = settings.corsOrigins.includes("*") || auth.configuredOrigin(origin);
  response.setHeader("Vary", "Origin");
  if (allowed) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
  }
  if (exchange.method !== "OPTIONS" || !exchange.header("access-control-request-method")) {
    if (allowed) response.setHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length, Content-Disposition");
    return false;
  }
  if (!allowed) return exchange.send(400, "Disallowed CORS origin"), true;
  exchange.send(200, "OK", {
    "Access-Control-Allow-Methods": "DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT", "Access-Control-Max-Age": "600",
    "Access-Control-Allow-Headers": exchange.header("access-control-request-headers") ?? "Authorization, Content-Type, Range",
  });
  return true;
}
