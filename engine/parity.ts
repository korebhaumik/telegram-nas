/** Builds both versions of the engine and runs the black-box tests in ../parity against each. */
import { join } from "node:path";

const ENGINE = import.meta.dir, PARITY = join(ENGINE, "../parity");
/** Which tests apply, as arguments for `bun test`. */
const TESTS: string[][] = [["tests/api-tree.test.ts", "tests/api-content.test.ts", "tests/auth.test.ts", "tests/harness.test.ts", "tests/webdav.test.ts", "tests/fake-telegram.test.ts", "tests/crash.test.ts", "tests/bot.test.ts", "tests/watcher.test.ts"], ["tests/golden.test.ts", "-t", "a vault stays shut with"]];

async function run(cwd: string, command: string[], env: Record<string, string> = {}): Promise<void> {
  const code = await Bun.spawn(command, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "inherit", "inherit"] }).exited;
  if (code) process.exit(code);
}

for (const flags of [[], ["--no-aot"]]) {
  const binary = join(ENGINE, "dist", flags.length ? "telegram-nas-jit" : "telegram-nas");
  await run(ENGINE, ["bun", "compile", ...flags, "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "main.ts", "--outfile", binary]);
  const env = { ENGINE_CMD: JSON.stringify([binary]) };
  for (const tests of TESTS) await run(PARITY, ["bun", "test", "--max-concurrency", "4", ...tests], env);
}
