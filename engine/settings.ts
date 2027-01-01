/**
 * Settings from the environment and one explicit settings file, with the names, defaults and value
 * formats of the Python engine. Bun's own .env loading is switched off in every build.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StartupError } from "./errors";

type Env = Record<string, string | undefined>;
const MIB = 1024 * 1024;
const DATABASE_PREFIX = "sqlite+aiosqlite:///";
const TEMPLATE_SECRETS = ["adminpassword", "naspassword", "default_master_password_please_change"];

/** A compiled engine has no folder of its own, so its defaults are relative to where it is started. */
const HOME_DIR = import.meta.dir.startsWith("/$bunfs") ? process.cwd() : import.meta.dir;

export const expandHome = (path: string): string => path.replace(/^~(?=\/|$)/, homedir());
export const isUnsafeSecret = (secret: string): boolean => [...secret].length < 12 || TEMPLATE_SECRETS.includes(secret) || secret.includes("change_this");

/** Reads the .env dialect of python-dotenv: quotes, comments, `export` and ${NAME:-default}. */
export function parseEnvFile(text: string, environment: Env = {}): Env {
  const values: Env = {};
  const line = /^[^\S\n]*(?:export[^\S\n]+)?([^\s=#'"]+)[^\S\n]*=[^\S\n]*(?:'((?:\\'|[^'])*)'|"((?:\\"|[^"])*)"|([^\n]*))/gm;
  for (const [, name, single, double, plain] of text.replace(/\r\n?/g, "\n").matchAll(line)) {
    const raw = single !== undefined ? single.replace(/\\([\\'])/g, "$1")
      : double !== undefined ? double.replace(/\\([\\'"abfnrtv])/g, (_, c: string) => ({ a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" })[c] ?? c)
      : plain!.replace(/(^|\s+)#.*$/, "").trimEnd();
    values[name!] = raw.replace(/\$\{([^}:]*)(?::-([^}]*))?\}/g, (_, key: string, fallback = "") => environment[key] ?? values[key] ?? fallback);
  }
  return values;
}

/** Python writes its patterns a little differently. The match must cover the whole origin. */
function originPattern(source: string): RegExp {
  const flags = /^\(\?([is]+)\)/.exec(source);
  const body = source.slice(flags?.[0].length ?? 0).replaceAll("(?P<", "(?<").replace(/\(\?P=(\w+)\)/g, "\\k<$1>").replaceAll("\\A", "^").replaceAll("\\Z", "$");
  return new RegExp(`^(?:${body})$`, flags?.[1]);
}

function reader(env: Env) {
  const folded = new Map(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
  const read = <T>(name: string, fallback: T, parse: (value: string) => T | undefined, expected: string): T => {
    const value = folded.get(name);
    if (value === undefined) return fallback;
    const parsed = parse(value);
    if (parsed === undefined) throw new StartupError(`${name} must be ${expected}`);
    return parsed;
  };
  return {
    text: (name: string, fallback: string) => read(name, fallback, (value) => value, "text"),
    integer: <T extends number | null>(name: string, fallback: T) => read<number | T>(name, fallback, (value) => {
      const number = /^\s*[+-]?\d+(\.0*)?\s*$/.test(value) ? Number(value) : NaN;
      return Number.isSafeInteger(number) ? number : undefined;
    }, "a whole number"),
    flag: (name: string, fallback: boolean) => read(name, fallback, (value) => {
      const word = value.trim().toLowerCase();
      return ["1", "true", "t", "yes", "y", "on"].includes(word) ? true : ["0", "false", "f", "no", "n", "off"].includes(word) ? false : undefined;
    }, "true or false"),
    list: (name: string, fallback: string[]) => read(name, fallback, (value) => {
      try {
        const list: unknown = JSON.parse(value);
        return Array.isArray(list) && list.every((item) => typeof item === "string") ? (list as string[]) : undefined;
      } catch {
        return undefined;
      }
    }, "a JSON list of strings"),
  };
}

/** The folder that holds the database, and with it the lock. Links are followed, so that two names for one vault share its lock. */
function vaultFolder(database: string): string {
  if (existsSync(database)) return dirname(realpathSync(database));
  let folder = dirname(database);
  const missing: string[] = [];
  while (!existsSync(folder)) {
    missing.unshift(basename(folder));
    folder = dirname(folder);
  }
  return join(realpathSync(folder), ...missing);
}

export function loadSettings(environment: Env = process.env) {
  const file = environment.NAS_ENV_FILE ?? join(HOME_DIR, ".env");
  const { text, integer, flag, list } = reader({ ...(existsSync(file) ? parseEnvFile(readFileSync(file, "utf8"), environment) : {}), ...environment });

  const url = text("DATABASE_URL", `${DATABASE_PREFIX}${join(HOME_DIR, "data/telegram_nas.db")}`);
  if (!url.startsWith(DATABASE_PREFIX) || url.endsWith(":memory:") || url.length === DATABASE_PREFIX.length) {
    throw new StartupError(`DATABASE_URL must be a SQLite file, such as ${DATABASE_PREFIX}/app/data/telegram_nas.db`);
  }
  const database = resolve(expandHome(url.slice(DATABASE_PREFIX.length)));
  const vaultDir = vaultFolder(database);

  const channelId = text("TELEGRAM_CHANNEL_ID", "-1000000000000").trim();
  if (!/^-?[0-9]+$/.test(channelId)) throw new StartupError("TELEGRAM_CHANNEL_ID: Use the immutable numeric Telegram channel ID, not a mutable @username");
  const token = text("TELEGRAM_BOT_TOKEN", "placeholder_token");
  const mock = flag("TELEGRAM_MOCK_MODE", false);
  const prefix = token.split(":", 1)[0]!;
  const adminId = text("TELEGRAM_ADMIN_USER_ID", "");
  const apiUrl = text("TELEGRAM_API_BASE_URL", "https://api.telegram.org").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(apiUrl) || !URL.canParse(apiUrl)) throw new StartupError("TELEGRAM_API_BASE_URL must be an http or https address");
  const hosted = apiUrl === "https://api.telegram.org";
  const attachmentMb = Math.max(1, integer("BOT_ATTACHMENT_MAX_MB", 19));

  const originRegex = text("CORS_ORIGIN_REGEX", "");
  let corsPattern: RegExp | null = null;
  try {
    if (originRegex) corsPattern = originPattern(originRegex);
  } catch {
    throw new StartupError("CORS_ORIGIN_REGEX is not a valid pattern");
  }
  const mount = text("WEBDAV_MOUNT_PATH", "/webdav").replace(/\/+$/, "");
  if (!/^\/[^?#%]+$/.test(mount) || /^\/api(\/|$)/.test(mount)) throw new StartupError("WEBDAV_MOUNT_PATH must be a path such as /webdav, outside /api");

  return {
    telegram: {
      token, channelId: String(BigInt(channelId)), apiUrl, hosted, mock, adminId,
      configured: token !== "" && token !== "placeholder_token" && !token.includes("your_telegram"),
      localFilesDir: text("TELEGRAM_LOCAL_FILES_DIR", ""),
      botEnabled: !mock && adminId !== "" && token !== "" && token !== "placeholder_token",
      attachmentMaxBytes: (hosted ? Math.min(19, attachmentMb) : attachmentMb) * MIB,
      /** Null while the token can't be a real one. */
      botId: mock ? "mock" : /^[0-9]+$/.test(prefix) ? prefix : null,
      identityConfirmed: flag("CONFIRM_LEGACY_STORAGE_IDENTITY", false),
    },
    masterPassword: text("NAS_MASTER_PASSWORD", "default_master_password_please_change"),
    salt: text("NAS_ENCRYPTION_SALT", "").trim(),
    encryptionMode: text("ENCRYPTION_MODE", "aes_256"),
    kdfIterations: integer<number | null>("PBKDF2_ITERATIONS", null),
    /** At 19 MiB, a sealed chunk stays below the 20 MB that hosted getFile allows. */
    chunkBytes: Math.max(1, Math.min(19, integer("CHUNK_SIZE_MB", 19))) * MIB,
    host: text("SERVER_HOST", "127.0.0.1"),
    port: integer<number | null>("PORT", null) ?? integer("SERVER_PORT", 8080),
    corsOrigins: list("CORS_ORIGINS", ["http://localhost:3000", "http://127.0.0.1:3000", "http://localhost:8080", "http://127.0.0.1:8080"]),
    corsPattern,
    /** Read from the environment only, as Uvicorn does. */
    trustedProxies: environment.FORWARDED_ALLOW_IPS ?? "127.0.0.1",
    web: { auth: flag("WEB_AUTH_ENABLED", false), username: text("WEB_USERNAME", "admin"), password: text("WEB_PASSWORD", "adminpassword") },
    webdav: {
      enabled: flag("WEBDAV_ENABLED", true), mount, username: text("WEBDAV_USERNAME", "nasuser"), password: text("WEBDAV_PASSWORD", "naspassword"),
      standalone: flag("WEBDAV_STANDALONE_PORT", false), port: integer("WEBDAV_PORT", 8081),
    },
    database, vaultDir,
    cacheDir: resolve(expandHome(text("CACHE_DIR", join(HOME_DIR, "data/cache")))),
    cacheMaxBytes: integer("MAX_CACHE_SIZE_GB", 5) * 1024 * MIB,
    watcher: { enabled: flag("WATCHER_ENABLED", false), shown: text("SYNC_FOLDER_PATH", "~/TelegramNAS_Sync") },
    backupIntervalHours: integer("BACKUP_INTERVAL_HOURS", 0),
    maxConcurrentUploads: Math.max(1, integer("MAX_CONCURRENT_UPLOADS", 3)),
    uploadPartBytes: integer("UPLOAD_PART_MB", 8) * MIB,
    uploadPartMaxBytes: integer("UPLOAD_PART_MAX_MB", 64) * MIB,
    uploadSessionTtlMs: integer("UPLOAD_SESSION_TTL_HOURS", 24) * 3_600_000,
    homeDir: HOME_DIR,
  };
}

export type Settings = ReturnType<typeof loadSettings>;

/** What a server must not do. `unlocks` tells whether the password is proven to open an existing vault. */
export function checkExposure(settings: Settings, unlocks: () => boolean, warn: (message: string) => void): void {
  if (!["127.0.0.1", "localhost", "::1"].includes(settings.host) && !settings.web.auth) throw new StartupError("Network exposure requires web authentication");
  if (settings.telegram.mock) return;
  if (isUnsafeSecret(settings.masterPassword)) {
    if (!unlocks()) throw new StartupError("A new vault requires a unique NAS_MASTER_PASSWORD of at least 12 characters. For an existing vault, retain the original password and verify its keys; do not simply replace it.");
    warn("Existing vault uses a weak/template master password. Keeping its verified original key for compatibility; do not change NAS_MASTER_PASSWORD without a key-rotation migration.");
  }
  if (settings.web.auth && isUnsafeSecret(settings.web.password)) throw new StartupError("Set a unique WEB_PASSWORD of at least 12 characters, even on loopback (proxies may expose it)");
  if (settings.webdav.enabled && isUnsafeSecret(settings.webdav.password)) throw new StartupError("Set a unique WEBDAV_PASSWORD of at least 12 characters");
}
