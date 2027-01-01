/**
 * Two engines taking turns on one vault, as a switch and a fallback would have them do. Set OTHER_ENGINE_CMD
 * to the second engine; without it there is nothing to compare, and this file is skipped.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, type FileNode } from "../client";
import { FakeTelegram } from "../fake-telegram";
import { Engine, engineCommand } from "../harness";

const other = process.env.OTHER_ENGINE_CMD;
const ENGINES = other ? [engineCommand(), engineCommand(other)] : [];
const AUTH = { Authorization: `Basic ${btoa("nasuser:parity-fake-webdav-password")}` };
const ROUNDS = 10, STEPS = 12;
const SEEDS = (process.env.SEEDS?.split(",") ?? ["1", "2", "3"]).map(Number);

/** Repeatable randomness, so that a failing seed can be run again. */
function random(seed: number) {
  let state = seed * 2654435761;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return { below, pick: <T>(items: T[]): T => items[below(items.length)]! };
}

describe.skipIf(!other)("two engines on one vault", () => {
  test.concurrent.each(SEEDS)("agree after every switch, with random changes from seed %d", async (seed) => {
    const { below, pick } = random(seed);
    await using telegram = await FakeTelegram.start();
    await using engine = new Engine({ ...telegram.settings, CHUNK_SIZE_MB: "1" });
    const client = new Client(engine);
    /** What the vault must hold: active files by path, and trashed ones by ID. */
    const files = new Map<string, string>(), trash = new Map<number, { path: string; content: string }>();
    let writes = 0;
    const content = () => `${seed}-${++writes} `.repeat(pick([0, 1, 1000, 300_000]));
    const nodes = async () => (await client.ok("GET", "/api/files?path=/Inbox")).items as FileNode[];
    const nodeAt = async (path: string) => (await nodes()).find((node) => node.path === path)!;
    const dav = async (method: string, path: string, init: RequestInit = {}) => {
      const response = await client.fetch(`/webdav${path}`, { ...init, method, headers: { ...AUTH, ...init.headers } });
      if (response.status !== 201 && response.status !== 204) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    };

    const steps = {
      async upload() {
        const path = `/Inbox/f${below(6)}`, text = content(), name = path.slice(7);
        if (below(2)) await client.file("/Inbox", name, text);
        else await client.publish("/Inbox", name, text);
        files.set(path, text);
      },
      async put() {
        const path = `/Inbox/f${below(6)}`, text = content();
        await dav("PUT", path, { body: text });
        files.set(path, text);
      },
      async copyOrMove() {
        if (!files.size) return;
        const from = pick([...files.keys()]), to = `/Inbox/f${below(6)}`, isMove = below(2) === 0;
        if (from === to) return;
        await dav(isMove ? "MOVE" : "COPY", from, { headers: { Destination: `/webdav${to}` } });
        files.set(to, files.get(from)!);
        if (isMove) files.delete(from);
      },
      async remove() {
        if (!files.size) return;
        const path = pick([...files.keys()]), { id } = await nodeAt(path), isPermanent = below(2) === 0;
        await client.ok("DELETE", `/api/files/${id}?permanent=${isPermanent}`);
        if (!isPermanent) trash.set(id, { path, content: files.get(path)! });
        files.delete(path);
      },
      async restore() {
        if (!trash.size) return;
        const [id, item] = pick([...trash]), { status } = await client.request("POST", `/api/files/restore/${id}`);
        expect(status).toBe(files.has(item.path) ? 409 : 200);
        if (status !== 200) return;
        files.set(item.path, item.content);
        trash.delete(id);
      },
    };
    const verify = async () => {
      const found = await nodes();
      expect(found.map((node) => node.path)).toEqual([...files.keys()].sort());
      for (const node of found) expect([node.path, (await client.text(node)) === files.get(node.path)]).toEqual([node.path, true]);
      expect((await client.trash()).map((node) => node.id).sort((a, b) => a - b)).toEqual([...trash.keys()].sort((a, b) => a - b));
    };

    for (let round = 0; round < ROUNDS; round++) {
      engine.command = ENGINES[(round + seed) % 2]!;
      await engine.start();
      if (below(2)) await client.ok("POST", "/api/system/cache/clear");
      await verify();
      for (let step = 0; step < STEPS; step++) await pick(Object.values(steps))();
      await verify();
      await (below(3) ? engine.stop() : engine.kill());
      expect(await engine.audit()).toEqual([]);
      if (!below(3)) expect(await engine.cli("backup")).toMatchObject({ code: 0 });
    }
  }, 180_000);

  test.concurrent.each([[0, 1], [1, 0]])("restore each other's backups (%d to %d)", async (from, to) => {
    await using telegram = await FakeTelegram.start();
    await using engine = new Engine(telegram.settings);
    const client = new Client(engine);
    engine.command = ENGINES[from]!;
    await engine.start();
    await client.file("/Inbox/Folder é", "kept.txt", "kept ".repeat(300_000));
    const trashed = await client.file("/Inbox", "trashed.txt", "trashed");
    await client.ok("DELETE", `/api/files/${trashed.id}`);
    await engine.stop();
    expect(await engine.cli("backup")).toMatchObject({ code: 0 });
    const bytes = Buffer.from([...telegram.documents.values()].find((document) => document.pinned)!.bytes), backup = join(engine.root, "backup.enc");
    for (const folder of ["vault", "cache"]) rmSync(join(engine.root, folder), { recursive: true });

    engine.command = ENGINES[to]!;
    for (const damaged of [bytes.subarray(0, bytes.length - 1), bytes.subarray(0, 8), Buffer.concat([bytes, Buffer.from("x")])]) {
      writeFileSync(backup, damaged);
      expect((await engine.cli("restore", backup)).code).not.toBe(0);
    }
    writeFileSync(backup, bytes);
    expect(await engine.cli("restore", backup)).toMatchObject({ code: 0 });
    expect(await engine.audit()).toEqual([]);
    expect((await engine.cli("restore", backup)).code).not.toBe(0); // Never over an existing vault, unless told to.
    expect(await engine.cli("restore", backup, "--replace")).toMatchObject({ code: 0 });
    expect(readFileSync(join(engine.root, "vault/encryption_salt.hex"), "utf8")).toMatch(/^[0-9a-f]{32}\s*$/);

    await engine.start();
    await client.ok("POST", `/api/files/restore/${trashed.id}`);
    expect(await client.text(trashed)).toBe("trashed");
    expect((await client.text((await client.ok("GET", "/api/files?path=/Inbox/Folder é")).items[0])).length).toBe(1_500_000);
    await engine.stop();
    expect(await engine.audit()).toEqual([]);
  }, 60_000);

  test.concurrent.each([[0, 1], [1, 0]])("never run at the same time (%d, then %d)", async (first, second) => {
    await using engine = new Engine();
    engine.command = ENGINES[first]!;
    await engine.start();
    engine.command = ENGINES[second]!;
    const { code, stderr } = await engine.cli("audit");
    expect([code === 0, stderr.includes("Vault is already in use")]).toEqual([false, true]);
  }, 60_000);
});
