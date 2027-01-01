import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { assertThrowaway, Engine, engineCommand, engineSettings, type Settings } from "../harness";

async function upload(engine: Engine, name: string, content: string): Promise<number> {
  const form = new FormData();
  form.set("file", new File([content], name));
  form.set("parent_path", "/Inbox");
  const response = await fetch(`${engine.url}/api/files/upload`, { method: "POST", body: form });
  expect(response.status).toBe(200);
  return ((await response.json()) as { node: { id: number } }).node.id;
}
const download = async (engine: Engine, id: number) => (await fetch(`${engine.url}/api/files/download/${id}`)).text();

/** SQLite removes its write-ahead log on a clean close, so a leftover one means a crash. */
const hasOpenJournal = (engine: Engine) => existsSync(join(engine.root, "vault/vault.db-wal"));

describe("engine process", () => {
  test("keeps files across a clean restart and removes its vault afterwards", async () => {
    let root: string;
    {
      await using engine = await Engine.start();
      root = engine.root;
      const id = await upload(engine, "kept.txt", "kept");
      await engine.stop();
      expect(engine.running).toBe(false);
      expect(hasOpenJournal(engine)).toBe(false);
      await engine.start();
      expect(await download(engine, id)).toBe("kept");
    }
    expect(existsSync(root)).toBe(false);
  }, 60_000);

  test("keeps published files after being killed, with a clean audit", async () => {
    await using engine = await Engine.start();
    const id = await upload(engine, "kept.txt", "survives");
    await engine.kill();
    expect(hasOpenJournal(engine)).toBe(true);
    expect(await engine.audit()).toEqual([]);
    await engine.start();
    expect(await download(engine, id)).toBe("survives");
  }, 60_000);

  test("audit reports a damaged vault", async () => {
    await using engine = await Engine.start();
    await upload(engine, "damaged.txt", "x");
    await engine.stop();
    rmSync(join(engine.root, "cache/mock_telegram"), { recursive: true });
    expect((await engine.audit()).map((finding) => finding.path)).toEqual(["/Inbox/damaged.txt"]);
  }, 60_000);

  test("the vault lock keeps offline commands away from a running server", async () => {
    await using engine = await Engine.start();
    const { code, stderr } = await engine.cli("audit");
    expect(code).not.toBe(0);
    expect(stderr).toContain("Vault is already in use");
    expect((await fetch(`${engine.url}/api/system/health`)).status).toBe(200);
  }, 60_000);

  test("a failed start reports the engine's own error", async () => {
    await expect(Engine.start({ TELEGRAM_CHANNEL_ID: "@not-numeric" })).rejects.toThrow(/exited while starting[\s\S]*numeric Telegram channel ID/);
  }, 60_000);
});

describe("last-resort cleanup", () => {
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };

  test("a failing test run leaves no engine process or vault behind", async () => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "parity-cleanup-")));
    const pidFile = join(sandbox, "pids");
    writeFileSync(pidFile, "");
    const pids = () => readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number);
    try {
      // Every engine process records its PID, then becomes the real engine.
      const command = ["/bin/sh", "-c", `echo $$ >> '${pidFile}'; exec "$0" "$@"`, ...engineCommand()];
      const run = Bun.spawn([process.execPath, "test", "./tests/fixtures/leaky.ts"], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, TMPDIR: sandbox, ENGINE_CMD: JSON.stringify(command) },
        stdin: "ignore", stdout: "ignore", stderr: "pipe",
      });
      const [stderr, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
      expect(code).toBe(1);
      expect(stderr).toContain("fails on purpose");
      expect(pids()).toHaveLength(3);
      for (let wait = 0; wait < 40 && pids().some(alive); wait++) await Bun.sleep(50);
      expect(pids().filter(alive)).toEqual([]);
      expect(readdirSync(sandbox)).toEqual(["pids"]);
    } finally {
      for (const pid of pids().filter(alive)) process.kill(pid, "SIGKILL");
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 60_000);

  test("an engine abandoned while starting does not spawn", async () => {
    const engine = new Engine();
    const starting = engine.start();
    engine.abandon();
    await expect(starting).rejects.toThrow("The engine was abandoned");
    expect(engine.running).toBe(false);
    expect(existsSync(engine.root)).toBe(false);
  });
});

describe("safety guard", () => {
  const roots: string[] = [];
  const sandbox = () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-guard-")));
    roots.push(root);
    return root;
  };
  afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

  const unsafe: [string, Settings][] = [
    ["a database outside the sandbox", { DATABASE_URL: "sqlite+aiosqlite:////srv/vault.db" }],
    ["a path that climbs out", { CACHE_DIR: `${realpathSync(tmpdir())}/parity-x/../../cache` }],
    ["a database server", { DATABASE_URL: "postgresql://localhost/vault" }],
    ["a relative cache folder", { CACHE_DIR: "cache" }],
    ["the real home folder", { HOME: homedir() }],
    ["a real-looking bot token", { TELEGRAM_BOT_TOKEN: "123456:AAEabc" }],
    ["a real-looking master password", { NAS_MASTER_PASSWORD: "correct horse battery" }],
    ["the real Telegram API", { TELEGRAM_MOCK_MODE: "false" }],
    ["a remote Telegram API", { TELEGRAM_MOCK_MODE: "false", TELEGRAM_API_BASE_URL: "https://api.telegram.org" }],
    ["a host that only looks local", { TELEGRAM_MOCK_MODE: "false", TELEGRAM_API_BASE_URL: "http://127.0.0.1.example.com" }],
    ["listening on the network", { SERVER_HOST: "0.0.0.0" }],
  ];
  test.each(unsafe)("refuses %s", (_, overrides) => {
    expect(() => engineSettings(sandbox(), 1, overrides)).toThrow("Refusing to start an engine");
  });

  test("refuses a vault outside the temporary folder", () => {
    expect(() => engineSettings(join(homedir(), "vault"), 1)).toThrow("is not a temporary directory");
  });

  test("refuses an existing settings file", () => {
    const root = sandbox(), settings = engineSettings(root, 1);
    writeFileSync(join(root, "no-env-file"), "");
    expect(() => assertThrowaway(root, settings)).toThrow("NAS_ENV_FILE must not exist");
  });

  test("allows a local fake Telegram server", () => {
    const local = { TELEGRAM_MOCK_MODE: "false", TELEGRAM_API_BASE_URL: "http://127.0.0.1:9000" };
    expect(engineSettings(sandbox(), 1, local).TELEGRAM_API_BASE_URL).toBe(local.TELEGRAM_API_BASE_URL);
  });

  test("never passes the developer's own settings on", () => {
    process.env.NAS_ENCRYPTION_SALT = "leak";
    try {
      expect(engineSettings(sandbox(), 1)).not.toHaveProperty("NAS_ENCRYPTION_SALT");
    } finally {
      delete process.env.NAS_ENCRYPTION_SALT;
    }
  });
});

test("ENGINE_CMD accepts a command line or a JSON array", () => {
  expect(engineCommand("/opt/engine --flag")).toEqual(["/opt/engine", "--flag"]);
  expect(engineCommand('["/opt/my engine"]')).toEqual(["/opt/my engine"]);
  expect(() => engineCommand("[1]")).toThrow("ENGINE_CMD");
  expect(engineCommand("").at(-1)).toEndWith("nas-engine/main.py");
});
