/** What the engine does once a minute: check Telegram, delete unused blobs, drop abandoned uploads, and back up when it is time. */
import { createBackup } from "./backup";
import { checkTelegram, type Services } from "./app";
import { messageOf } from "./errors";
import { log } from "./log";

const EVERY_MS = 60_000;

export class Maintenance {
  private readonly stopping = new AbortController();
  private loop: Promise<void> = Promise.resolve();
  private nextBackup: number;

  constructor(private readonly services: Services) {
    this.nextBackup = this.afterInterval();
  }

  private afterInterval(): number {
    const hours = this.services.settings.backupIntervalHours;
    return hours > 0 ? performance.now() + hours * 3_600_000 : Infinity;
  }

  start(): void {
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.race([this.loop, Bun.sleep(5000)]);
  }

  private async run(): Promise<void> {
    const { signal } = this.stopping, { state } = this.services;
    while (!signal.aborted) {
      try {
        await this.pass(signal);
        state.maintenanceError = null;
      } catch (error) {
        if (signal.aborted) return;
        state.maintenanceError = messageOf(error);
        log.error(`Maintenance failed: ${messageOf(error)}`);
      }
      const next = Promise.withResolvers<void>(), timer = setTimeout(next.resolve, EVERY_MS);
      signal.addEventListener("abort", () => next.resolve(), { once: true });
      if (signal.aborted) next.resolve();
      await next.promise;
      clearTimeout(timer);
    }
  }

  private async pass(signal: AbortSignal): Promise<void> {
    const { services } = this;
    await checkTelegram(services);
    if (signal.aborted) return;
    await services.cleanup.run(signal);
    await services.sessions.expire(services.settings.uploadSessionTtlMs);
    if (performance.now() < this.nextBackup || signal.aborted) return;
    this.nextBackup = this.afterInterval();
    await createBackup(services);
  }
}
