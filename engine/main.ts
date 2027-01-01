/** The Telegram NAS engine. Without arguments it serves; offline commands need the server to be stopped. */
import { Bot } from "./bot";
import { runCommand } from "./commands";
import { App, checkTelegram, createServices } from "./app";
import { VaultFile } from "./db";
import { messageOf, StartupError } from "./errors";
import { lockVault } from "./lock";
import { log } from "./log";
import { Maintenance } from "./maintenance";
import { checkExposure, loadSettings } from "./settings";
import { Watcher } from "./watcher";

async function serve(): Promise<void> {
  const settings = loadSettings();
  const lock = lockVault(settings.vaultDir), file = new VaultFile(settings);
  checkExposure(settings, () => file.unlocks(), log.warn);
  if (!settings.web.auth) log.warn("Web authentication explicitly disabled; do not expose this API through a proxy");

  const services = createServices(settings, file.initialize());
  services.uploads.recover();
  const app = new App(services), maintenance = new Maintenance(services);
  const bot = settings.telegram.botEnabled ? new Bot(services) : null, watcher = settings.watcher.enabled ? new Watcher(services) : null;
  const stopped = new Promise<void>((resolve) => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => resolve());
  });
  await checkTelegram(services);
  await app.listen();
  maintenance.start();
  bot?.start();
  watcher?.start();
  log.info(`Ready at http://${settings.host}:${settings.port} (Telegram available: ${services.state.online})`);

  await stopped;
  log.info("Shutting down");
  await app.close();
  await Promise.all([maintenance.stop(), bot?.stop(), watcher?.stop()]);
  file.close();
  lock.release();
}

async function main(args: string[]): Promise<number> {
  if (args.length) return runCommand(args);
  await serve();
  return 0;
}

main(process.argv.slice(2)).then((code) => process.exit(code), (error: unknown) => {
  log.error(error instanceof StartupError ? error.message : `${error instanceof Error ? error.stack : messageOf(error)}`);
  process.exit(1);
});
