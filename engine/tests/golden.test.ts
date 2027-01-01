/** Reading every file of the sample vaults, through the same code that serves downloads. */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServices } from "../app";
import type { Bytes } from "../crypto";
import { VaultFile } from "../db";
import { loadSettings } from "../settings";

const GOLDEN = join(import.meta.dir, "../../contract-tests/golden");
const names = readdirSync(GOLDEN, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true })));

test.each(names)("%s: files read back whole and in part", async (name) => {
  const sample = join(GOLDEN, name), info = JSON.parse(readFileSync(join(sample, "vault.json"), "utf8"));
  const folder = mkdtempSync(join(tmpdir(), "nas-engine-")), blobs = join(folder, "blobs");
  folders.push(folder);
  mkdirSync(blobs);
  copyFileSync(join(sample, "vault.sqlite"), join(folder, "vault.db"));
  // The samples belong to another bot, so their files are read from a local Bot API server's folder.
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    const { file_id } = (await request.json()) as { file_id: string };
    return Response.json({ ok: true, result: { file_path: join(blobs, `${messages.get(file_id)}.bin`) } });
  } });
  const settings = loadSettings({
    ...info.settings, NAS_MASTER_PASSWORD: info.settings.NAS_MASTER_PASSWORD ?? "parity-fake-master-password", NAS_ENCRYPTION_SALT: info.salt, NAS_ENV_FILE: join(folder, "none"), CACHE_DIR: join(folder, "cache"),
    DATABASE_URL: `sqlite+aiosqlite:///${folder}/vault.db`, TELEGRAM_BOT_TOKEN: "123456:parity-fake-token", TELEGRAM_CHANNEL_ID: "-1001", TELEGRAM_API_BASE_URL: `http://127.0.0.1:${server.port}`, TELEGRAM_LOCAL_FILES_DIR: blobs, CONFIRM_LEGACY_STORAGE_IDENTITY: "true",
  });
  const file = new VaultFile(settings);
  const messages = new Map<string, number>();
  try {
    const { tree, reader, store } = createServices(settings, file.initialize());
    for (const { tg_file_id, tg_message_id } of store.all<{ tg_file_id: string; tg_message_id: number }>("SELECT * FROM file_chunks")) {
      messages.set(tg_file_id, tg_message_id);
      copyFileSync(join(sample, "documents", `${tg_message_id}.bin`), join(blobs, `${tg_message_id}.bin`));
    }
    const read = async (path: string, start: number, end: number) => {
      using open = reader.open(tree.byPath(path)!.id);
      return Buffer.concat(await Array.fromAsync(reader.range(open, start, end)) as Bytes[]);
    };
    for (const { path, size, sha256 } of info.files as { path: string; size: number; sha256: string }[]) {
      if (!size) continue;
      const whole = await read(path, 0, size - 1);
      expect([path, createHash("sha256").update(whole).digest("hex")]).toEqual([path, sha256]);
      const from = Math.floor(size / 3), to = size - 1 - Math.floor(size / 5);
      expect((await read(path, from, to)).equals(whole.subarray(from, to + 1))).toBe(true);
    }
  } finally {
    file.close();
    await server.stop(true);
  }
});
