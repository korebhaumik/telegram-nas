import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockVault } from "../lock";
import { checkExposure, loadSettings, parseEnvFile } from "../settings";

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true })));
function folder(): string {
  folders.push(mkdtempSync(join(tmpdir(), "nas-engine-")));
  return folders.at(-1)!;
}
/** Never reads this machine's own settings file. */
const load = (env: Record<string, string> = {}) => loadSettings({ NAS_ENV_FILE: join(folder(), "none"), DATABASE_URL: `sqlite+aiosqlite:///${folder()}/v.db`, ...env });

test("reads settings files like python-dotenv", () => {
  const text = `A=1\nexport B = two words # note\nC='x # y'\nD="a\\nb"\nE=\${A}-\${NOPE:-d}\n# F=1\nG=a#b\nH=\nI="two\nlines"`;
  expect(parseEnvFile(text)).toEqual({ A: "1", B: "two words", C: "x # y", D: "a\nb", E: "1-d", G: "a#b", H: "", I: "two\nlines" });
});

describe("limits", () => {
  test("keep chunks below what hosted Telegram lets bots download", () => {
    expect([load({ CHUNK_SIZE_MB: "500" }).chunkBytes, load({ CHUNK_SIZE_MB: "0" }).chunkBytes]).toEqual([19 * 1024 ** 2, 1024 ** 2]);
  });
  test("refuse a channel name, which could later belong to somebody else", () => {
    expect(() => load({ TELEGRAM_CHANNEL_ID: "@backup" })).toThrow("immutable numeric");
  });
});

describe("a server refuses to start", () => {
  const strong = { NAS_MASTER_PASSWORD: "a-long-fake-password", WEB_PASSWORD: "a-long-fake-password", WEBDAV_PASSWORD: "a-long-fake-password" };
  const check = (env: Record<string, string>, unlocks = false) => () => checkExposure(load({ ...strong, ...env }), () => unlocks, () => {});
  test.each([
    ["on the network without a login", { SERVER_HOST: "0.0.0.0" }, "Network exposure"],
    ["with a template master password", { NAS_MASTER_PASSWORD: "default_master_password_please_change" }, "NAS_MASTER_PASSWORD"],
    ["with a short web password", { WEB_AUTH_ENABLED: "true", WEB_PASSWORD: "short" }, "WEB_PASSWORD"],
    ["with a template WebDAV password", { WEBDAV_PASSWORD: "please_change_this_one" }, "WEBDAV_PASSWORD"],
  ])("%s", (_, env, message) => expect(check(env)).toThrow(message));
  test("but an existing vault may keep its weak password", () => expect(check({ NAS_MASTER_PASSWORD: "short" }, true)).not.toThrow());
});

test("one engine per vault, until it lets go", () => {
  const vault = folder(), lock = lockVault(vault);
  expect(() => lockVault(vault)).toThrow("Vault is already in use");
  lock.release();
  lockVault(vault).release();
});
