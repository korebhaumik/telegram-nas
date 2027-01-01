/**
 * Vaults written by past versions of the Python engine, in golden/. Any engine must open them, keep
 * every file, go on writing to them, and restore their backups on an empty machine.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, type FileNode } from "../client";
import { FakeTelegram } from "../fake-telegram";
import { documents, golden, GOLDEN, type Golden, names, open, type Sample } from "../golden/vault";
import { Engine, type Settings } from "../harness";

const CONFIRMED = { CONFIRM_LEGACY_STORAGE_IDENTITY: "true" };
const LEGACY = names.filter((name) => name.startsWith("first-"));
/** What the owner must set to open a vault: the first versions did not record their bot and channel. */
const confirmation = (name: string): Settings => (LEGACY.includes(name) ? CONFIRMED : {});

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1);

async function walk(client: Client, path: string): Promise<FileNode[]> {
  const { items } = (await client.ok("GET", `/api/files?path=${encodeURIComponent(path)}`)) as { items: FileNode[] };
  return (await Promise.all(items.map(async (item) => (item.is_directory ? [item, ...(await walk(client, item.path))] : [item])))).flat();
}

/** Every folder is there, and every file downloads with its original bytes, straight from Telegram. */
async function expectContents(engine: Engine, { folders, files }: Pick<Golden, "folders" | "files">): Promise<void> {
  const client = new Client(engine);
  await client.ok("POST", "/api/system/cache/clear");
  const nodes = await walk(client, "/");
  expect(nodes.filter((node) => node.is_directory).map((node) => node.path).sort()).toEqual([...folders].sort());
  const found = await Promise.all(nodes.filter((node) => !node.is_directory).map(async (node): Promise<Sample> => {
    const bytes = new Uint8Array(await (await client.fetch(`/api/files/download/${node.id}`)).arrayBuffer());
    expect([node.path, node.size]).toEqual([node.path, bytes.length]);
    return { path: node.path, size: bytes.length, sha256: sha256(bytes) };
  }));
  expect(found.sort(byPath)).toEqual([...files].sort(byPath));
}

/** The trashed file comes back with its bytes. */
async function expectTrash(engine: Engine, trashed: Sample): Promise<void> {
  const client = new Client(engine);
  const items = await client.trash();
  expect(items.map((item) => [item.name, item.size])).toEqual([[trashed.path.split("/").pop()!, trashed.size]]);
  await client.ok("POST", `/api/files/restore/${items[0]!.id}`);
  expect(sha256(new TextEncoder().encode(await client.text(items[0]!)))).toBe(trashed.sha256);
  await client.ok("DELETE", `/api/files/${items[0]!.id}`);
}

async function expectSoundVault(engine: Engine): Promise<void> {
  const { code, stdout, stderr } = await engine.cli("audit", "--remote");
  expect({ code, findings: code ? stdout + stderr : "" }).toEqual({ code: 0, findings: "" });
}

/** What a refused start must leave as it was: the key material, and where every file is stored. */
function keys(database: string): unknown[] {
  const connection = new Database(database);
  try {
    connection.run("PRAGMA wal_checkpoint(TRUNCATE)"); // So that the file alone is the whole vault.
    return [
      "SELECT key, value FROM system_metadata ORDER BY key",
      "SELECT id, path, size, encrypted_cek, cek_iv FROM file_nodes ORDER BY id",
      "SELECT node_id, chunk_index, tg_file_id, iv, tag FROM file_chunks ORDER BY id",
    ].map((query) => connection.query(query).all());
  } finally {
    connection.close();
  }
}

describe.each(names)("the %s vault", (name) => {
  const vault = golden(name);

  test.concurrent("opens, and every file is intact", async () => {
    await using telegram = await FakeTelegram.start();
    await using engine = open(name, telegram, confirmation(name));
    await engine.start();
    await expectContents(engine, vault);
    await expectTrash(engine, vault.trashed);
    // Opening an old vault must not remove anything from Telegram, also not on a second start.
    await engine.stop();
    await engine.start();
    await expectContents(engine, vault);
    await engine.stop();
    expect([...telegram.documents.keys()]).toEqual(vault.documents.map((document) => document.messageId));
    await expectSoundVault(engine);
  }, 60_000);

  test.concurrent("takes new files next to the old ones", async () => {
    await using telegram = await FakeTelegram.start();
    await using engine = open(name, telegram, confirmation(name));
    await engine.start();
    const client = new Client(engine), text = new TextEncoder();
    await client.file("/Inbox", "hello.txt", "Replaced today.\n");
    await client.file("/Inbox/Letters 2026", "new.txt", "New today.\n");
    await engine.stop();
    await engine.start();
    const now = (path: string, content: string): Sample => ({ path, size: content.length, sha256: sha256(text.encode(content)) });
    await expectContents(engine, { folders: vault.folders, files: [
      ...vault.files.filter((file) => file.path !== "/Inbox/hello.txt"),
      now("/Inbox/hello.txt", "Replaced today.\n"), now("/Inbox/Letters 2026/new.txt", "New today.\n"),
    ] });
    await engine.stop();
    await expectSoundVault(engine);
  }, 60_000);

  test.concurrent("is restored from its backup on an empty machine", async () => {
    await using telegram = await FakeTelegram.start();
    telegram.load(documents(name));
    // The first backups hold no salt, so the owner has to bring it.
    const salt: Settings = LEGACY.includes(name) ? { NAS_ENCRYPTION_SALT: vault.salt } : {};
    await using engine = new Engine({ ...telegram.settings, ...vault.settings, ...confirmation(name), ...salt });
    const backup = join(engine.root, "backup.enc");
    copyFileSync(join(GOLDEN, name, "documents", `${vault.backup}.bin`), backup);
    if (name === "first-modes-none") {
      expect((await engine.cli("restore", backup)).code).not.toBe(0); // Nothing proves who wrote it.
      expect((await engine.cli("restore", backup, "--allow-legacy-plaintext")).code).toBe(0);
    } else expect(await engine.cli("restore", backup)).toMatchObject({ code: 0 });
    await engine.start();
    await expectContents(engine, vault);
    await expectTrash(engine, vault.trashed);
    await engine.stop();
    expect(telegram.documents.size).toBe(vault.documents.length);
    await expectSoundVault(engine);
  }, 60_000);
});

describe("a vault stays shut", () => {
  const WRONG = "another-fake-master-password";
  const refused: [string, string, Settings][] = [
    ["the wrong password", "segments-aes-256", { NAS_MASTER_PASSWORD: WRONG }],
    ["the wrong password, before vaults could check it", "first-release", { ...CONFIRMED, NAS_MASTER_PASSWORD: WRONG }],
    ["the wrong password on a plaintext vault", "current-none", { NAS_MASTER_PASSWORD: WRONG }],
    ["another mode", "segments-aes-256", { ENCRYPTION_MODE: "aes_128" }],
    ["another number of key iterations", "segments-aes-256", { PBKDF2_ITERATIONS: "99999" }],
    ["another salt", "segments-aes-256", { NAS_ENCRYPTION_SALT: "00".repeat(16) }],
    ["another channel", "segments-aes-256", { TELEGRAM_CHANNEL_ID: "-1002" }],
    ["a channel nobody confirmed", "first-release", {}],
  ];

  test.concurrent.each(refused)("with %s", async (_, name, settings) => {
    await using telegram = await FakeTelegram.start();
    await using engine = open(name, telegram, settings);
    const database = join(engine.root, "vault/vault.db"), before = keys(database);
    await expect(engine.start()).rejects.toThrow("exited");
    expect(keys(database)).toEqual(before);
    expect(telegram.callsTo("deleteMessage")).toEqual([]);
  }, 60_000);

  test.concurrent("against a backup from another channel", async () => {
    const name = "segments-aes-256", vault = golden(name);
    await using telegram = await FakeTelegram.start();
    await using engine = new Engine({ ...telegram.settings, ...vault.settings, TELEGRAM_CHANNEL_ID: "-1002" });
    const backup = join(engine.root, "backup.enc");
    copyFileSync(join(GOLDEN, name, "documents", `${vault.backup}.bin`), backup);
    for (const flags of [[], ["--replace"]]) expect((await engine.cli("restore", backup, ...flags)).code).not.toBe(0);
  }, 60_000);

  test.concurrent("against a backup with the wrong password or a changed byte", async () => {
    const name = "segments-aes-256", vault = golden(name);
    await using telegram = await FakeTelegram.start();
    await using wrong = new Engine({ ...telegram.settings, ...vault.settings, NAS_MASTER_PASSWORD: WRONG });
    await using engine = new Engine({ ...telegram.settings, ...vault.settings });
    const bytes = readFileSync(join(GOLDEN, name, "documents", `${vault.backup}.bin`));
    writeFileSync(join(wrong.root, "backup.enc"), bytes);
    expect((await wrong.cli("restore", join(wrong.root, "backup.enc"))).code).not.toBe(0);
    for (const at of [20, bytes.length - 1]) { // In the readable header, then in the seal.
      const changed = Buffer.from(bytes);
      changed[at]! ^= 1;
      writeFileSync(join(engine.root, "backup.enc"), changed);
      expect([at, (await engine.cli("restore", join(engine.root, "backup.enc"))).code]).not.toEqual([at, 0]);
    }
  }, 60_000);
});
