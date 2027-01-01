/** What the engine does once a minute: check Telegram. */
import { checkTelegram, type Services } from "./app";
import { messageOf } from "./errors";
import { log } from "./log";

const EVERY_MS = 60_000;

export class Maintenance {
  private readonly stopping = new AbortController();
  private loop: Promise<void> = Promise.resolve();

  constructor(private readonly services: Services) {}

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
        await checkTelegram(this.services);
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
}
