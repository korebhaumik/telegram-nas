/** Builds both versions of the engine and runs the black-box tests in ../contract-tests against each. */
import { join } from "node:path";

const ENGINE = import.meta.dir, CONTRACT_TESTS = join(ENGINE, "../contract-tests");
const AOT = join(ENGINE, "dist/telegram-nas"), REGULAR = join(ENGINE, "dist/telegram-nas-jit");

async function run(cwd: string, command: string[], env: Record<string, string> = {}): Promise<void> {
  const code = await Bun.spawn(command, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "inherit", "inherit"] }).exited;
  if (code) process.exit(code);
}

const build = (binary: string, ...flags: string[]) =>
  run(ENGINE, ["bun", "compile", ...flags, "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "main.ts", "--outfile", binary]);

await build(AOT);
await build(REGULAR, "--no-aot");
// The regular build is the fallback, so the two also have to take turns on one vault.
for (const [binary, other] of [[AOT, REGULAR], [REGULAR, AOT]] as const) {
  await run(CONTRACT_TESTS, ["bun", "test", "--max-concurrency", "4", "tests"], { ENGINE_CMD: JSON.stringify([binary]), OTHER_ENGINE_CMD: JSON.stringify([other]) });
}
