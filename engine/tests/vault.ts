/** An engine without its HTTP server, on a throwaway vault with mock storage. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServices } from "../app";
import { VaultFile } from "../db";
import { loadSettings } from "../settings";

const cleanups: (() => void)[] = [];
export const removeVaults = () => cleanups.splice(0).forEach((cleanup) => cleanup());

export function services() {
  const folder = mkdtempSync(join(tmpdir(), "nas-engine-"));
  const settings = loadSettings({
    NAS_ENV_FILE: join(folder, "none"), DATABASE_URL: `sqlite+aiosqlite:///${folder}/vault.db`, CACHE_DIR: join(folder, "cache"), TELEGRAM_MOCK_MODE: "true", CHUNK_SIZE_MB: "2", NAS_MASTER_PASSWORD: "fake-master-password",
  });
  const file = new VaultFile(settings);
  cleanups.push(() => (file.close(), rmSync(folder, { recursive: true })));
  return createServices(settings, file.initialize());
}
