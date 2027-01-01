/** Offline commands. They take the vault lock, so they refuse to run next to a server. */
import { existsSync, readFileSync } from "node:fs";
import { createServices, type Services } from "./app";
import { auditVault, rechunk } from "./audit";
import { createBackup, forgetBackup, restoreBackup } from "./backup";
import { VaultFile } from "./db";
import { StartupError } from "./errors";
import { lockVault } from "./lock";
import { loadSettings, type Settings } from "./settings";

const USAGE = `Usage, without arguments to start the server, or with the server stopped:
  backup
  restore FILE [--replace] [--allow-legacy-plaintext]
  audit [--remote]
  rechunk NODE_ID
  forget-backup SNAPSHOT`;

async function withVault(work: (file: VaultFile, settings: Settings) => number | Promise<number>): Promise<number> {
  const settings = loadSettings(), lock = lockVault(settings.vaultDir);
  try {
    const file = new VaultFile(settings);
    try {
      return await work(file, settings);
    } finally {
      file.close();
    }
  } finally {
    lock.release();
  }
}

const withServices = (work: (services: Services) => number | Promise<number>) => withVault((file, settings) => work(createServices(settings, file.initialize())));

/** Returns the exit code. */
export function runCommand([command, ...rest]: string[]): Promise<number> {
  const flags = new Set(rest.filter((item) => item.startsWith("--"))), [argument] = rest.filter((item) => !item.startsWith("--"));
  const allowed: Record<string, string[]> = { restore: ["--replace", "--allow-legacy-plaintext"], audit: ["--remote"], backup: [], rechunk: [], "forget-backup": [] };
  const isKnown = command !== undefined && command in allowed && [...flags].every((flag) => allowed[command]!.includes(flag));
  if (!isKnown || (["restore", "rechunk", "forget-backup"].includes(command) && !argument) || (command === "rechunk" && !/^\d+$/.test(argument!))) throw new StartupError(USAGE);

  if (command === "restore") {
    if (!existsSync(argument!)) {
      console.log(`❌ File not found: ${argument}`);
      return Promise.resolve(2);
    }
    return withVault((file, settings) => {
      restoreBackup(settings, file, readFileSync(argument!), { replace: flags.has("--replace"), allowLegacyPlaintext: flags.has("--allow-legacy-plaintext") });
      console.log("✅ Restore completed successfully! Validate cache-free file downloads before relying on this vault.");
      return 0;
    });
  }
  return withServices(async (services) => {
    if (command === "backup") {
      const { snapshot, fileId, messageId } = await createBackup(services);
      console.log(`✅ Backup created! Snapshot: ${snapshot}, Telegram File ID: ${fileId}, Message ID: ${messageId}`);
    } else if (command === "forget-backup") {
      console.log(`Released ${forgetBackup(services, argument!)} references. That snapshot is no longer guaranteed recoverable; remote cleanup is queued.`);
    } else if (command === "rechunk") {
      const node = await rechunk(services, Number(argument));
      console.log(`Rechunked ${node.path}: ${node.size} bytes; original preserved if publication failed`);
    } else {
      const findings = await auditVault(services, flags.has("--remote"));
      console.log(JSON.stringify(findings, null, 2));
      return findings.length ? 1 : 0;
    }
    return 0;
  });
}
