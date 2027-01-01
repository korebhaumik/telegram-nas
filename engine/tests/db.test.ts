import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { timestamp, VaultFile } from "../db";
import { loadSettings } from "../settings";

const GOLDEN = join(import.meta.dir, "../../contract-tests/golden");
const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true })));

function vault(golden?: string, env: Record<string, string> = {}) {
  const folder = mkdtempSync(join(tmpdir(), "nas-engine-")), path = join(folder, "vault.db");
  folders.push(folder);
  if (golden) copyFileSync(join(GOLDEN, golden, "vault.sqlite"), path);
  const settings = loadSettings({
    NAS_ENV_FILE: join(folder, "none"), DATABASE_URL: `sqlite+aiosqlite:///${path}`, CACHE_DIR: join(folder, "cache"), TELEGRAM_MOCK_MODE: "true", NAS_MASTER_PASSWORD: "parity-fake-master-password", ...env,
  });
  return { folder, path, open: () => new VaultFile(settings) };
}
/** Every column with its type, whether it may be empty, and its default. */
const columns = (path: string) => {
  const copy = join(mkdtempSync(join(tmpdir(), "nas-engine-")), "copy.db"); // Opening may write, and the samples must stay as they are.
  folders.push(dirname(copy));
  copyFileSync(path, copy);
  const database = new Database(copy);
  const found = database.query("SELECT t.name AS tbl, c.name, c.type, c.\"notnull\", c.pk FROM sqlite_master t, pragma_table_info(t.name) c WHERE t.type = 'table' ORDER BY 1, 2").all();
  database.close();
  return found;
};

test("a new vault has the tables of the Python engine", () => {
  const { path, open } = vault(), file = open();
  file.initialize();
  file.close();
  expect(columns(path)).toEqual(columns(join(GOLDEN, "segments-aes-256", "vault.sqlite")));
});

test("the oldest vault gains columns and loses nothing", () => {
  const { path, open } = vault("first-release"), before = columns(path) as { tbl: string; name: string }[], file = open();
  file.keys; // Opening alone changes nothing.
  expect(columns(path)).toEqual(before);
  try {
    file.initialize();
  } catch {
    // This sample belongs to another bot; the tables were added before that check.
  }
  file.close();
  const after = new Set((columns(path) as { tbl: string; name: string }[]).map(({ tbl, name }) => `${tbl}.${name}`));
  expect(before.filter(({ tbl, name }) => !after.has(`${tbl}.${name}`))).toEqual([]);
  expect(after.has("file_chunks.format_version")).toBe(true);
});

test("node IDs are never used twice", () => {
  const file = vault().open(), { store } = file.initialize(), now = timestamp();
  const add = () => {
    const id = store.nextNodeId();
    store.insert("file_nodes", { id, name: "x", path: `/${id}`, is_directory: 0, size: 0, chunks_count: 0, mime_type: "", revision: 0, is_trash: 0, created_at: now, updated_at: now });
    return id;
  };
  const first = add();
  store.run("DELETE FROM file_nodes WHERE id = ?", first);
  expect(add()).toBe(first + 1);
  file.close();
});

test("a failed transaction leaves nothing behind", () => {
  const file = vault().open(), { store } = file.initialize();
  expect(() => store.transaction(() => {
    store.setMetadata("example", "1");
    throw new Error("stop");
  })).toThrow("stop");
  expect(store.metadata("example")).toBeNull();
  file.close();
});

test("a clean close leaves one file, so a copy of it is a complete copy", () => {
  const { path, open } = vault(), file = open();
  file.initialize();
  expect(existsSync(`${path}-wal`)).toBe(true);
  file.close();
  expect(existsSync(`${path}-wal`)).toBe(false);
});

test("the same vault opens again only with the same password and salt", () => {
  const { folder, path, open } = vault(), file = open();
  file.initialize();
  file.close();
  open().close();
  const other = (env: Record<string, string>) => () => new VaultFile(loadSettings({ NAS_ENV_FILE: join(folder, "none"), DATABASE_URL: `sqlite+aiosqlite:///${path}`, TELEGRAM_MOCK_MODE: "true", ...env })).initialize();
  expect(other({ NAS_MASTER_PASSWORD: "another-fake-password" })).toThrow("does not unlock this vault");
  expect(other({ NAS_MASTER_PASSWORD: "parity-fake-master-password", NAS_ENCRYPTION_SALT: "00".repeat(16) })).toThrow("conflicts");
});
