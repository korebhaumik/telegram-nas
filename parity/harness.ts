/**
 * Runs an engine as a separate process on a throwaway vault.
 *
 * The suite is the contract between the Python engine and its Bun replacement, so nothing
 * here may import engine code. ENGINE_CMD picks the engine (a JSON array or a plain command
 * line, with absolute paths); the default is the Python engine in this repository.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 15_000;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export type Settings = Record<string, string>;

/** Obviously fake, yet long enough for the engine's startup guards. */
const FAKE: Settings = {
  TELEGRAM_BOT_TOKEN: "123456:parity-fake-token",
  TELEGRAM_CHANNEL_ID: "-1001",
  NAS_MASTER_PASSWORD: "parity-fake-master-password",
  WEB_PASSWORD: "parity-fake-web-password",
  WEBDAV_PASSWORD: "parity-fake-webdav-password",
};

export function engineCommand(raw = process.env.ENGINE_CMD): string[] {
  if (raw?.trim()) {
    const command: unknown = raw.trim().startsWith("[") ? JSON.parse(raw) : raw.trim().split(/\s+/);
    if (!Array.isArray(command) || !command.length || command.some((part) => typeof part !== "string")) {
      throw new Error("ENGINE_CMD must be a command line or a JSON array of strings");
    }
    return command as string[];
  }
  const venv = join(REPO, "nas-engine/.venv/bin/python");
  return [existsSync(venv) ? venv : "python3", join(REPO, "nas-engine/main.py")];
}

/** The complete environment of an engine. Nothing is inherited except PATH. */
export function engineSettings(root: string, port: number, overrides: Settings = {}): Settings {
  const settings: Settings = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    TMPDIR: join(root, "tmp"),
    NAS_ENV_FILE: join(root, "no-env-file"),
    DATABASE_URL: `sqlite+aiosqlite:///${join(root, "vault/vault.db")}`,
    CACHE_DIR: join(root, "cache"),
    SYNC_FOLDER_PATH: join(root, "sync"),
    TELEGRAM_MOCK_MODE: "true",
    ENCRYPTION_MODE: "aes_256",
    SERVER_HOST: "127.0.0.1",
    PORT: String(port),
    ...FAKE,
    ...overrides,
  };
  assertThrowaway(root, settings);
  return settings;
}

/** Refuses anything that could reach a real vault, a real bot or the network. */
export function assertThrowaway(root: string, settings: Settings): void {
  const refuse = (why: string): never => {
    throw new Error(`Refusing to start an engine: ${why}`);
  };
  const inside = (parent: string, path: string) => {
    const rest = relative(parent, path);
    return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
  };
  if (!inside(realpathSync(tmpdir()), root)) refuse(`${root} is not a temporary directory`);

  const database = settings.DATABASE_URL ?? "";
  if (!database.startsWith("sqlite+aiosqlite:///")) refuse("DATABASE_URL must be a SQLite file");
  const paths: Settings = { DATABASE_URL: database.slice("sqlite+aiosqlite:///".length) };
  for (const name of ["NAS_ENV_FILE", "CACHE_DIR", "SYNC_FOLDER_PATH", "TMPDIR"]) paths[name] = settings[name] ?? "";
  if (settings.TELEGRAM_LOCAL_FILES_DIR) paths.TELEGRAM_LOCAL_FILES_DIR = settings.TELEGRAM_LOCAL_FILES_DIR;
  for (const [name, path] of Object.entries(paths)) {
    if (!isAbsolute(path) || !inside(root, resolve(path))) refuse(`${name} is outside the temporary vault`);
  }
  if (settings.HOME !== root) refuse("HOME must be the temporary vault");
  if (existsSync(paths.NAS_ENV_FILE!)) refuse("NAS_ENV_FILE must not exist");

  for (const name of ["TELEGRAM_BOT_TOKEN", "NAS_MASTER_PASSWORD", "WEB_PASSWORD", "WEBDAV_PASSWORD"]) {
    if (!settings[name]?.includes("fake")) refuse(`${name} must contain "fake"`);
  }
  if (!LOOPBACK.has(settings.SERVER_HOST ?? "")) refuse("SERVER_HOST must be loopback");
  if (settings.TELEGRAM_MOCK_MODE !== "true") {
    const api = settings.TELEGRAM_API_BASE_URL;
    if (!api || !URL.canParse(api) || !LOOPBACK.has(new URL(api).hostname)) {
      refuse("without mock mode, TELEGRAM_API_BASE_URL must be a local fake");
    }
  }
}

let nextPort = 20_000 + Math.floor(Math.random() * 10_000);

/**
 * Never the same port twice in a row, and never one that the system hands out by itself (32768 and up). An
 * outgoing connection or another engine could take such a port before the engine listens, and then answer for it.
 */
async function freePort(): Promise<number> {
  for (;;) {
    const port = (nextPort = nextPort >= 30_000 ? 20_000 : nextPort + 1), probe = createServer();
    const free = await new Promise<boolean>((done) => probe.once("error", () => done(false)).listen(port, "127.0.0.1", () => done(true)));
    if (!free) continue;
    await new Promise((closed) => probe.close(closed));
    return port;
  }
}

// Engines are detached, so an interrupted test run must take them down itself. `bun test`
// never emits "exit"; there, preload.ts calls disposeAll() after the last test.
const live = new Set<Engine>();
process.on("exit", () => live.forEach((engine) => engine.abandon()));
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) process.on(signal, () => process.exit(code));

/** Removes every engine that a failed or timed-out test left behind. */
export async function disposeAll(): Promise<void> {
  const results = await Promise.allSettled([...live].map((engine) => engine[Symbol.asyncDispose]()));
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length) throw new AggregateError(errors, "Some engines could not be cleaned up");
}

type Child = Bun.Subprocess<"ignore", "pipe", "pipe">;

export interface Finding {
  id: number;
  path: string;
  issue: string;
}

/** One vault, and at most one server process on it at a time. `await using` cleans both up. */
export class Engine implements AsyncDisposable {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "telegram-nas-parity-")));
  url = "";
  /** May be changed while the engine is stopped, to hand the vault to another one. */
  command = engineCommand();
  private child: Child | null = null;
  private readonly commands = new Set<Child>();
  private abandoned = false;
  private output = "";

  constructor(private readonly overrides: Settings = {}) {
    live.add(this);
  }

  /** Creates a vault and starts a server on it. */
  static async start(overrides: Settings = {}): Promise<Engine> {
    const engine = new Engine(overrides);
    try {
      await engine.start();
      return engine;
    } catch (error) {
      await engine[Symbol.asyncDispose]();
      throw error;
    }
  }

  get logs(): string {
    return this.output;
  }

  get running(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Starts a server on the existing vault and waits until it is healthy. */
  async start(): Promise<void> {
    if (this.running) throw new Error("The engine is already running");
    const port = await freePort();
    this.url = `http://127.0.0.1:${port}`;
    const child = (this.child = this.spawn(port, []));
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!this.running) throw new Error(`The engine exited while starting\n${await this.drained(child)}`);
      const healthy = await fetch(`${this.url}/api/system/health`, { signal: AbortSignal.timeout(2000) })
        .then((response) => response.ok, () => false);
      if (healthy) return;
      await Bun.sleep(50);
    }
    await this.kill();
    throw new Error(`The engine was not healthy after ${START_TIMEOUT_MS / 1000}s\n${this.output}`);
  }

  /** Asks the server to shut down, as Docker does. */
  async stop(): Promise<void> {
    await this.end("SIGTERM");
  }

  /** Simulates a crash or power cut: no handler or cleanup code gets to run. */
  async kill(): Promise<void> {
    await this.end("SIGKILL");
  }

  /** Runs an offline command, such as `audit`, on this vault. */
  async cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const child = this.spawn(await freePort(), args, false);
    this.commands.add(child);
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]).finally(() => this.commands.delete(child));
    return { code, stdout, stderr };
  }

  /** Checks every stored chunk. The server must be stopped. */
  async audit(): Promise<Finding[]> {
    const { code, stdout, stderr } = await this.cli("audit", "--remote");
    try {
      const findings = JSON.parse(stdout) as Finding[];
      if (Array.isArray(findings) && (code === 0) === (findings.length === 0)) return findings;
    } catch {
      // Reported below, with the output.
    }
    throw new Error(`audit failed with exit code ${code}\n${stdout}\n${stderr}`);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.abandoned = true;
    try {
      const commands = [...this.commands];
      for (const child of commands) this.signal(child, "SIGKILL");
      await Promise.all([this.kill(), ...commands.map((child) => child.exited)]);
    } finally {
      this.abandon();
    }
  }

  /** Last-resort synchronous cleanup. Tests use `await using` instead. */
  abandon(): void {
    this.abandoned = true;
    for (const child of [this.child, ...this.commands]) if (child) this.signal(child, "SIGKILL");
    live.delete(this);
    rmSync(this.root, { recursive: true, force: true });
  }

  private spawn(port: number, args: string[], record = true): Child {
    // A start that was still pending must not bring the process or the vault back.
    if (this.abandoned) throw new Error("The engine was abandoned");
    const env = engineSettings(this.root, port, this.overrides);
    for (const folder of ["tmp", "vault", "cache", "sync"]) {
      mkdirSync(join(this.root, folder), { recursive: true });
    }
    // Its own process group, so a wrapper such as `uv run` can't leave the real engine behind.
    // The sandbox as working directory keeps Bun engines from loading a repository .env.
    const child = Bun.spawn([...this.command, ...args], {
      cwd: this.root, env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    if (record) for (const stream of [child.stdout, child.stderr]) void this.record(stream);
    return child;
  }

  private async record(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    for await (const part of stream) this.output += decoder.decode(part, { stream: true });
  }

  private async drained(child: Child): Promise<string> {
    await child.exited;
    await Bun.sleep(50);
    return this.output;
  }

  private async end(signal: "SIGTERM" | "SIGKILL"): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.signal(child, signal);
    // Wait for the whole group: a wrapper can exit before the engine it started.
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (this.signal(child, 0) && Date.now() < deadline) await Bun.sleep(10);
    const ignored = this.signal(child, "SIGKILL");
    await child.exited;
    this.child = null;
    if (ignored) throw new Error(`The engine ignored ${signal} for ${STOP_TIMEOUT_MS / 1000}s\n${this.output}`);
  }

  /** Signals the engine's process group; returns whether any of it was still alive. */
  private signal(child: Child, signal: "SIGTERM" | "SIGKILL" | 0): boolean {
    try {
      return process.kill(-child.pid, signal);
    } catch (error) {
      // macOS answers EPERM, not ESRCH, while a dead group waits to be reaped.
      if (["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  }
}
