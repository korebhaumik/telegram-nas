/** Run by harness.test.ts in a child `bun test`. Not named *.test.ts, so normal runs skip it. */
import { test } from "bun:test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../../harness";

test("leaks a running engine, a running command and a pending start", async () => {
  const engine = await Engine.start();
  void engine.cli("audit").catch(() => {});
  void Engine.start().catch(() => {});
  // The parent test's ENGINE_CMD records one PID per process.
  while (readFileSync(join(tmpdir(), "pids"), "utf8").trim().split("\n").length < 3) await Bun.sleep(10);
  throw new Error("fails on purpose");
}, 30_000);
