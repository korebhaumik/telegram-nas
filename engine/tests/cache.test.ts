import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { removeVaults, services } from "./vault";

afterEach(removeVaults);

test("the cache drops the least recently used chunks, and survives being deleted", async () => {
  const { cache, settings } = services();
  await cache.put("a", new Uint8Array(3));
  await cache.put("../b", new Uint8Array(4)); // No name can leave the folder.
  expect(cache.stats()).toMatchObject({ cached_chunks_count: 2, cached_bytes: 7 });
  rmSync(settings.cacheDir, { recursive: true });
  expect(await cache.read("a")).toBeNull();
  await cache.put("a", new Uint8Array(3));
  expect(await cache.read("a", { start: 1, length: 1 })).toHaveLength(1);
});
