/** Too many failed sign-ins lock a client out for a while. */
import { clientKey } from "./addresses";
import { VaultError } from "./errors";
import { log } from "./log";

const MAX_FAILURES = 10, WINDOW_MS = 300_000, MAX_CLIENTS = 10_000;

export class LoginThrottle {
  /** Times of failed sign-ins, ordered by the client's latest failure. */
  private readonly failures = new Map<string, number[]>();

  constructor(private readonly name: string, private readonly clock: () => number = () => performance.now()) {}

  check(host: string): void {
    const key = clientKey(host), now = this.clock();
    const recent = (this.failures.get(key) ?? []).filter((at) => at > now - WINDOW_MS);
    if (!recent.length) this.failures.delete(key);
    if (recent.length < MAX_FAILURES) return;
    const wait = Math.ceil((recent[0]! + WINDOW_MS - now) / 1000);
    throw new VaultError(`Too many failed sign-ins. Try again in ${Math.ceil(wait / 60)} min.`, 429, { "Retry-After": String(wait) });
  }

  fail(host: string): void {
    const key = clientKey(host);
    const recent = [...(this.failures.get(key) ?? []), this.clock()].slice(-MAX_FAILURES);
    this.failures.delete(key);
    this.failures.set(key, recent);
    if (this.failures.size > MAX_CLIENTS) this.failures.delete(this.failures.keys().next().value!);
    if (recent.length === MAX_FAILURES) log.warn(`Too many failed ${this.name} sign-ins from ${key}; blocking its password attempts`);
  }
}
