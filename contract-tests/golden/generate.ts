/**
 * Writes the sample vaults: `bun golden/generate.ts [name...]`. PYTHON must name an interpreter
 * with the dependencies that version lists in nas-engine/requirements.txt.
 *
 * Real past versions of the former Python engine, taken from git, make them, so they hold what those
 * versions really stored.
 * Run it only to add a vault. Replacing one would drop the proof that existing data still opens.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "../client";
import { FakeTelegram } from "../fake-telegram";
import { Engine, type Settings } from "../harness";
import { GOLDEN, type Golden, type Sample } from "./vault";

const REPO = join(GOLDEN, "../..");
const MIB = 1024 * 1024;
const PASSWORD = "golden-fake-master-password-é";

interface Recipe {
  commit: string;
  settings: Settings;
  /** Size of the one large file, if any. */
  large?: number;
}

const RECIPES: Record<string, Recipe> = {
  // The first version: one seal per chunk, no password check, no revisions.
  "first-release": { commit: "8f75fb9", settings: { ENCRYPTION_MODE: "aes_256" } },
  // The version that added modes. Its backups of plaintext vaults are not authenticated.
  "first-modes-aes-128": { commit: "65f2805", settings: { ENCRYPTION_MODE: "aes_128" } },
  "first-modes-none": { commit: "65f2805", settings: { ENCRYPTION_MODE: "none" } },
  // The last version that sealed a whole chunk at once.
  "before-segments": { commit: "b25eb06~1", settings: { ENCRYPTION_MODE: "aes_256" } },
  // The format still in use. Two segments in one chunk, then two chunks.
  "segments-aes-256": { commit: "3d1fc26", settings: { ENCRYPTION_MODE: "aes_256" }, large: MIB + 1000 },
  "segments-aes-128": { commit: "3d1fc26", settings: { ENCRYPTION_MODE: "aes_128", CHUNK_SIZE_MB: "1" }, large: MIB + 1000 },
  "current-none": { commit: "3d1fc26", settings: { ENCRYPTION_MODE: "none", CHUNK_SIZE_MB: "1", PBKDF2_ITERATIONS: "5" }, large: MIB + 1000 },
};

/** Checks out one version of the engine. The first versions could only reach the real Telegram, so point them at the fake. */
function checkout(commit: string, into: string): void {
  const archive = Bun.spawnSync(["git", "archive", commit, "nas-engine"], { cwd: REPO });
  if (!archive.success) throw new Error(archive.stderr.toString());
  const unpacked = Bun.spawnSync(["tar", "-x", "-C", into], { stdin: archive.stdout });
  if (!unpacked.success) throw new Error(unpacked.stderr.toString());
  const edit = (file: string, from: string | RegExp, to: string) => {
    const path = join(into, "nas-engine", file), text = readFileSync(path, "utf8");
    if (!text.match(from)) throw new Error(`${commit}: ${file} has no ${from}`);
    writeFileSync(path, text.replace(from, to));
  };
  if (readFileSync(join(into, "nas-engine/config.py"), "utf8").includes("TELEGRAM_API_BASE_URL")) return;
  edit("telegram_driver/client.py", 'base_url: str = "https://api.telegram.org"', 'base_url: str = __import__("os").environ["TELEGRAM_API_BASE_URL"]');
  edit("main.py", "from telegram_driver.bot import create_bot_dispatcher", "create_bot_dispatcher = lambda: (None, None)");
}

const sample = (path: string, bytes: Uint8Array): Sample => ({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });

async function generate(name: string, { commit, settings, large }: Recipe): Promise<void> {
  const source = mkdtempSync(join(tmpdir(), "golden-"));
  try {
    checkout(commit, source);
    process.env.ENGINE_CMD = JSON.stringify([process.env.PYTHON ?? "python3", join(source, "nas-engine/main.py")]);
    await using telegram = await FakeTelegram.start();
    const own = { ...settings, NAS_MASTER_PASSWORD: PASSWORD };
    await using engine = new Engine({ ...telegram.settings, ...own, WEB_AUTH_ENABLED: "false", WATCHER_ENABLED: "false" });
    await engine.start();
    const client = new Client(engine), files: Sample[] = [];
    const add = async (folder: string, file: string, content: string | Uint8Array<ArrayBuffer>) => {
      const { status, body } = await client.upload(folder, file, content);
      if (status !== 200) throw new Error(`${name}: ${file}: ${status} ${JSON.stringify(body)}`);
      files.push(sample(`${folder}/${file}`, typeof content === "string" ? new TextEncoder().encode(content) : content));
    };
    await client.ok("POST", "/api/files/mkdir", { path: "/Inbox/Letters 2026/été 😀" });
    await add("/Inbox", "hello.txt", "Hello from the past.\n");
    await add("/Inbox", "empty.txt", "");
    await add("/Inbox/Letters 2026/été 😀", "日本語 naïve.md", "# Unicode\n");
    if (large) await add("/Inbox", "large.bin", Uint8Array.from({ length: large }, (_, i) => (i * 31 + (i >> 12)) & 255));
    await add("/Inbox", "old plans.txt", "Trashed, not gone.\n");
    const trashed = files.pop()!;
    const { items } = await client.ok("GET", "/api/files?path=/Inbox");
    await client.ok("DELETE", `/api/files/${items.find((item: { name: string }) => item.name === "old plans.txt").id}`);
    await engine.stop();

    const before = new Set(telegram.documents.keys());
    const backup = await engine.cli("backup");
    const [message, ...extra] = [...telegram.documents.keys()].filter((id) => !before.has(id));
    if (backup.code || !message || extra.length) throw new Error(`${name}: backup failed\n${backup.stderr}`);

    const database = join(engine.root, "vault/vault.db");
    const connection = new Database(database);
    connection.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const { value: salt } = connection.query("SELECT value FROM system_metadata WHERE key = 'encryption_salt'").get() as { value: string };
    connection.close();

    const target = join(GOLDEN, name);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(join(target, "documents"), { recursive: true });
    copyFileSync(database, join(target, "vault.sqlite"));
    for (const { messageId, bytes } of telegram.documents.values()) writeFileSync(join(target, "documents", `${messageId}.bin`), bytes);
    const golden: Golden = {
      engine: commit, settings: own, salt,
      folders: ["/Inbox", "/Inbox/Letters 2026", "/Inbox/Letters 2026/été 😀"], files, trashed, backup: message,
      documents: [...telegram.documents.values()].map(({ bytes: _, ...rest }) => rest),
    };
    writeFileSync(join(target, "vault.json"), `${JSON.stringify(golden, null, 2)}\n`);
    console.log(`${name}: ${telegram.documents.size} documents`);
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
}

const wanted = process.argv.slice(2);
for (const [name, recipe] of Object.entries(RECIPES)) {
  if (wanted.length ? wanted.includes(name) : !existsSync(join(GOLDEN, name))) await generate(name, recipe);
}
