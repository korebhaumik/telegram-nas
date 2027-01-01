import { describe, expect, test } from "bun:test";
import { clientKey, ProxyTrust } from "../addresses";
import { parseBasic } from "../auth";
import { parseRange } from "../http";
import { LoginThrottle } from "../throttle";

describe("the client behind proxies", () => {
  test.each([
    ["127.0.0.1", "127.0.0.1", "203.0.113.9", "203.0.113.9"],
    ["127.0.0.1", "203.0.113.1", "198.51.100.7", "203.0.113.1"], // An unknown peer can claim anything.
    ["127.0.0.1,10.0.0.0/8", "10.1.2.3", "198.51.100.7, 203.0.113.9, 10.0.0.2", "203.0.113.9"], // What the client itself prepended does not count.
    ["10.0.0.0/9", "10.200.0.1", "203.0.113.9", "10.200.0.1"],
    ["::1,2001:db8::/48", "2001:db8:0:5::1", "[2001:db9::1]:443", "2001:db9::1"],
    ["*", "8.8.8.8", "203.0.113.9, 10.0.0.2", "203.0.113.9"],
  ])("with %s trusted, %s forwarding %p is %s", (trusted, peer, forwarded, client) => {
    expect(new ProxyTrust(trusted).client(peer, [forwarded])).toBe(client);
  });
});

test("login counters cover an IPv6 /64, and see through mapped IPv4", () => {
  expect(clientKey("2001:db8:1:2::5")).toBe(clientKey("2001:db8:1:2:ffff::9"));
  expect(clientKey("2001:db8:1:3::5")).not.toBe(clientKey("2001:db8:1:2::5"));
  expect(clientKey("::ffff:10.0.0.1")).toBe(clientKey("10.0.0.1"));
});

test("a blocked client may try again after five minutes", () => {
  let now = 0;
  const throttle = new LoginThrottle("test", () => now);
  for (let i = 0; i < 10; i++) {
    throttle.check("10.0.0.1");
    throttle.fail("10.0.0.1");
    now += 1000;
  }
  expect(() => throttle.check("10.0.0.1")).toThrow("Try again in 5 min");
  expect(() => throttle.check("10.0.0.2")).not.toThrow();
  now = 299_000;
  expect(() => throttle.check("10.0.0.1")).toThrow("Try again in 1 min");
  now = 300_001;
  expect(() => throttle.check("10.0.0.1")).not.toThrow();
});

test("Basic headers", () => {
  const header = (text: string) => `Basic ${Buffer.from(text).toString("base64")}`;
  expect(parseBasic(header("é:a:b"))).toEqual({ username: "é", password: "a:b" });
  expect(parseBasic("Bearer x")).toBeNull();
  for (const bad of ["Basic", "Basic !!!!", header("no colon"), `Basic ${Buffer.from([0xff, 0x3a]).toString("base64")}`]) expect(parseBasic(bad)).toBeUndefined();
});

test("byte ranges", () => {
  expect([parseRange("bytes=2-", 10), parseRange("bytes=-3", 10), parseRange("bytes=0-99", 10), parseRange("bytes=0-1,4-5", 10), parseRange(undefined, 10)]).toEqual([[2, 9], [7, 9], [0, 9], null, null]);
  for (const bad of ["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=-", "items=0-1"]) expect(() => parseRange(bad, 10)).toThrow("not satisfiable");
});
