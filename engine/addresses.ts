/** Who is really connecting: the same reading of X-Forwarded-For and FORWARDED_ALLOW_IPS as Uvicorn. */
import { isIPv4, isIPv6 } from "node:net";

/** The bytes of an address. Null for anything else, including short forms such as 127.1. */
export function parseAddress(text: string): number[] | null {
  if (isIPv4(text)) return text.split(".").map(Number);
  if (!isIPv6(text) || text.includes("%")) return null;
  const expanded = text.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) => `${(Number(a) * 256 + Number(b)).toString(16)}:${(Number(c) * 256 + Number(d)).toString(16)}`);
  const [left = "", right] = expanded.split("::");
  const groups = (part: string | undefined) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  const head = groups(left), tail = groups(right);
  const all = right === undefined ? head : [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  return all.flatMap((group) => [group >> 8, group & 255]);
}

const isMapped = (bytes: number[]) => bytes.length === 16 && bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255;
const plain = (bytes: number[]) => (isMapped(bytes) ? bytes.slice(12) : bytes);

/** One login counter per IPv4 address or IPv6 /64, which is what a single customer controls. */
export function clientKey(host: string): string {
  const bytes = parseAddress(host);
  if (!bytes) return host || "unknown";
  const address = plain(bytes);
  return address.length === 4 ? address.join(".") : `${Buffer.from(address.slice(0, 8)).toString("hex")}/64`;
}

/** `address`, `address:port` or `[address]:port`. Anything odd is returned as it is, so it never looks trusted. */
function withoutPort(value: string): string {
  const bracket = /^\[([^\]]*)\](?::\d+)?$/.exec(value);
  if (bracket) return bracket[1]!;
  return /^[^:]+:\d+$/.test(value) ? value.slice(0, value.indexOf(":")) : value;
}

export class ProxyTrust {
  private readonly everyone: boolean;
  private readonly names = new Set<string>();
  private readonly networks: { bytes: number[]; bits: number }[] = [];

  constructor(allowed: string) {
    this.everyone = allowed === "*";
    for (const item of this.everyone ? [] : allowed.split(",").map((part) => part.trim())) {
      const [address = "", length] = item.split("/"), bytes = parseAddress(address);
      const bits = length === undefined ? (bytes?.length ?? 0) * 8 : /^\d+$/.test(length) ? Number(length) : -1;
      if (bytes && bits >= 0 && bits <= bytes.length * 8) this.networks.push({ bytes, bits });
      else this.names.add(item);
    }
  }

  trusts(host: string): boolean {
    if (this.everyone || this.names.has(host)) return true;
    const parsed = parseAddress(host);
    if (!parsed) return false;
    const bytes = plain(parsed);
    return this.networks.some((network) => network.bytes.length === bytes.length
      && bytes.every((byte, index) => ((byte ^ network.bytes[index]!) & (0xff00 >> Math.max(0, Math.min(8, network.bits - index * 8))) & 0xff) === 0));
  }

  /** The nearest address that is not a trusted proxy. */
  client(peer: string, forwarded: string[]): string {
    if (!forwarded.length || !this.trusts(peer)) return peer;
    const hosts = forwarded.join(",").split(",").map((host) => withoutPort(host.trim()));
    return (this.everyone ? hosts[0] : hosts.findLast((host) => !this.trusts(host)) ?? hosts[0]) || peer;
  }
}
