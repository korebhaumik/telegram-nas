/** One engine per vault, whatever its version: a flock on a file next to the database. */
import { dlopen } from "bun:ffi";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { StartupError } from "./errors";

const LOCK_EX = 2, LOCK_NB = 4;

/** Holds the lock until `release` is called or the process ends, however it ends. */
export function lockVault(vaultDir: string): { release: () => void } {
  const { symbols } = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: ["i32", "i32"], returns: "i32" } });
  mkdirSync(vaultDir, { recursive: true });
  const file = openSync(join(vaultDir, ".engine.lock"), "a");
  if (symbols.flock(file, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(file);
    throw new StartupError("Vault is already in use. Run one engine worker and stop it before offline maintenance.");
  }
  return { release: () => closeSync(file) };
}
