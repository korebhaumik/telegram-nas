/** Offline commands. They take the vault lock, so they refuse to run next to a server. */
import { createServices, type Services } from "./app";
import { auditVault, rechunk } from "./audit";
import { VaultFile } from "./db";
import { StartupError } from "./errors";
import { lockVault } from "./lock";
import { loadSettings, type Settings } from "./settings";

const USAGE = `Usage, without arguments to start the server, or with the server stopped:
  audit [--remote]
  rechunk NODE_ID`;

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
  const allowed: Record<string, string[]> = { audit: ["--remote"], rechunk: [] };
  const isKnown = command !== undefined && command in allowed && [...flags].every((flag) => allowed[command]!.includes(flag));
  if (!isKnown || (command === "rechunk" && !/^\d+$/.test(argument ?? ""))) throw new StartupError(USAGE);

  return withServices(async (services) => {
    if (command === "rechunk") {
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
