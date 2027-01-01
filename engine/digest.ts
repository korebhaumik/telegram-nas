/** WebDAV login. Finder prefers Digest, which never sends the password itself. */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { parseBasic, sameText } from "./auth";
import { VaultError } from "./errors";
import type { Exchange } from "./http";
import type { Settings } from "./settings";
import { LoginThrottle } from "./throttle";

const REALM = "/";
const NONCE_MS = 8 * 3_600_000;
const md5 = (text: string) => createHash("md5").update(text).digest("hex");

const pathOf = (uri: string): string | null => {
  try {
    return decodeURIComponent(uri.replace(/^https?:\/\/[^/]*/i, "").split("?")[0]!);
  } catch {
    return null;
  }
};

export class DavAuth {
  private readonly logins = new LoginThrottle("WebDAV");
  private readonly secret = randomBytes(32);

  constructor(private readonly settings: Settings["webdav"]) {}

  private nonce(issued = Date.now(), salt = randomBytes(8).toString("hex")): string {
    const text = `${issued.toString(36)}.${salt}`;
    return `${text}.${createHmac("sha256", this.secret).update(text).digest("hex").slice(0, 32)}`;
  }

  private isFresh(nonce: string): boolean {
    const [issued = "", salt = ""] = nonce.split("."), at = parseInt(issued, 36);
    return at > Date.now() - NONCE_MS && sameText(nonce, this.nonce(at, salt));
  }

  private refuse(stale = false): VaultError {
    return new VaultError("Authentication required", 401, { "WWW-Authenticate": `Digest realm="${REALM}", nonce="${this.nonce()}", algorithm=MD5, qop="auth"${stale ? ", stale=true" : ""}` });
  }

  require(exchange: Exchange): void {
    const header = exchange.header("authorization")?.trim();
    if (!header) throw this.refuse();
    this.logins.check(exchange.client);
    const verdict = /^digest\b/i.test(header) ? this.digest(exchange, header) : this.basic(header);
    if (verdict === true) return;
    if (verdict !== "stale") this.logins.fail(exchange.client);
    if (/^basic\b/i.test(header)) throw new VaultError("Authentication required", 401, { "WWW-Authenticate": `Basic realm="${REALM}"` });
    throw this.refuse(verdict === "stale");
  }

  private basic(header: string): boolean {
    const login = parseBasic(header);
    if (!login) return false;
    const name = sameText(login.username, this.settings.username), password = sameText(login.password, this.settings.password);
    return name && password;
  }

  /** "stale" means the password is right but the nonce is from before a restart: clients then retry by themselves. */
  private digest(exchange: Exchange, header: string): boolean | "stale" {
    const fields: Record<string, string> = {};
    for (const [, name, quoted, plain] of header.slice(6).matchAll(/(\w+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) fields[name!.toLowerCase()] = quoted?.replace(/\\(.)/g, "$1") ?? plain!;
    const { username = "", realm, nonce = "", uri = "", response = "", qop, nc = "", cnonce = "", algorithm = "MD5" } = fields;
    const path = pathOf(uri);
    if (realm !== REALM || algorithm.toUpperCase() !== "MD5" || (qop !== undefined && qop !== "auth") || path === null || path !== pathOf(exchange.request.url ?? "")) return false;
    const secret = md5(`${this.settings.username}:${REALM}:${this.settings.password}`), action = md5(`${exchange.method}:${uri}`);
    const expected = md5(qop ? `${secret}:${nonce}:${nc}:${cnonce}:${qop}:${action}` : `${secret}:${nonce}:${action}`);
    const name = sameText(username, this.settings.username), answer = sameText(response.toLowerCase(), expected);
    if (!name || !answer) return false;
    return this.isFresh(nonce) ? true : "stale";
  }
}
