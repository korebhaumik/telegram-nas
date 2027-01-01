/**
 * Crashes and races around uploads. Whatever happens, a file is either the old version or the new one,
 * complete, and Telegram ends up holding exactly the blobs that the vault refers to.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "../client";
import { FakeTelegram, type Hold } from "../fake-telegram";
import { Engine } from "../harness";

const MIB = 1024 * 1024;
const OLD = "The old version.\n";
/** Two chunks, as the engines here store 1 MiB per chunk. */
const NEW = "The new version. ".repeat(Math.ceil(MIB / 17) + 10);
const AUTH = { Authorization: `Basic ${btoa("nasuser:parity-fake-webdav-password")}` };

/** A vault whose /Inbox/file holds OLD, stored as the one document in the channel. */
async function setup() {
  const telegram = await FakeTelegram.start();
  const engine = new Engine({ ...telegram.settings, CHUNK_SIZE_MB: "1" });
  const client = new Client(engine);
  await engine.start();
  const node = await client.file("/Inbox", "file", OLD);
  return {
    telegram, engine, client, node,
    async [Symbol.asyncDispose]() {
      await engine[Symbol.asyncDispose]();
      await telegram[Symbol.asyncDispose]();
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Waits for the held request. An upload that is answered without getting there fails the test at once. */
const reach = (held: Hold, answer: Promise<unknown>) =>
  Promise.race([held.reached, answer.then((early) => Promise.reject(new Error(`Answered too early: ${early}`)))]);

/**
 * Starts again and lets cleanup run. Then only `documents` may be left, plus up to `unknown` blobs whose
 * reply the engine never saw, and every file must check out.
 */
async function expectAfterRestart({ telegram, engine, client }: Setup, content: string, documents: number, unknown = 0): Promise<void> {
  if (engine.running) await engine.stop();
  const database = new Database(join(engine.root, "vault/vault.db"));
  database.run("UPDATE remote_cleanup SET next_attempt_at = NULL"); // Retries are due now, not in two minutes.
  database.close();
  await engine.start();
  for (let wait = 0; wait < (unknown ? 20 : 100) && telegram.documents.size !== documents; wait++) await Bun.sleep(50);
  await client.ok("POST", "/api/system/cache/clear");
  const { items } = await client.ok("GET", "/api/files?path=/Inbox");
  expect(items.map((item: { name: string }) => item.name)).toEqual(["file"]);
  expect(await client.text(items[0]) === content).toBe(true);
  await engine.stop();
  expect(telegram.documents.size).toBeWithin(documents, documents + unknown + 1);
  expect(await engine.audit()).toEqual([]);
}

/** Every way to send NEW to /Inbox/file. The result settles when the engine answers or dies. */
const WAYS = {
  async dashboard({ client }: Setup, id = crypto.randomUUID()) {
    await stage(client, id, NEW);
    await client.ok("POST", `/api/files/uploads/${id}/complete`);
    return client.finished(id).then(() => 200, () => 409);
  },
  async form({ client }: Setup, id = crypto.randomUUID()) {
    return (await client.upload("/Inbox", "file", NEW, { upload_id: id })).status;
  },
  async WebDAV({ client }: Setup) {
    return (await client.fetch("/webdav/Inbox/file", { method: "PUT", body: NEW, headers: AUTH })).status;
  },
};

async function stage(client: Client, id: string, content: string, bytes = content.length): Promise<void> {
  await client.ok("POST", "/api/files/uploads", { upload_id: id, filename: "file", size: content.length, parent_path: "/Inbox" });
  await client.ok("PUT", `/api/files/uploads/${id}?offset=0`, content.slice(0, bytes));
}

describe.concurrent("a crash", () => {
  describe.each(Object.keys(WAYS) as (keyof typeof WAYS)[])("during a %s upload", (way) => {
    // A blob whose reply never came is unknown to the engine, so that one stays. ARCHITECTURE.md lists this limit.
    test.each([
      ["before the first chunk reaches Telegram", "before", 0, 0],
      ["before the reply to the first chunk", "after", 0, 1],
      ["before the second chunk reaches Telegram", "before", 1, 0],
      ["before the reply to the last chunk", "after", 1, 1],
    ] as const)("%s keeps the old file", async (_, when, skip, unknown) => {
      await using vault = await setup();
      const held = vault.telegram.hold("sendDocument", when, skip);
      const answer = WAYS[way](vault).catch(() => "no answer");
      await reach(held, answer);
      await vault.engine.kill();
      expect(await answer).not.toBe(200);
      await expectAfterRestart(vault, OLD, 1 + unknown);

      await vault.engine.start();
      expect(await WAYS[way](vault)).toBeOneOf([200, 201, 204]);
      await expectAfterRestart(vault, NEW, 2 + unknown);
    }, 60_000);
  });

  test("creates nothing under a new name", async () => {
    await using vault = await setup();
    const held = vault.telegram.hold("sendDocument", "before", 1);
    const answer = vault.client.upload("/Inbox/New folder", "other", NEW).catch(() => "no answer");
    await reach(held, answer);
    await vault.engine.kill();
    await answer;
    await vault.engine.start();
    expect((await vault.client.request("GET", "/api/files?path=/Inbox/New folder")).body.items ?? []).toEqual([]);
    await vault.client.request("DELETE", `/api/files/${(await vault.client.ok("GET", "/api/files?path=/Inbox")).items.find((item: { is_directory: boolean }) => item.is_directory)?.id ?? 0}?permanent=true`);
    await expectAfterRestart(vault, OLD, 1);
  }, 60_000);

  // The commit happens somewhere in this window. Both results are fine; anything in between is not.
  test.each([0, 2, 4, 7, 11, 16, 25, 40])("%d ms after the last reply leaves one complete version", async (delay) => {
    await using vault = await setup();
    const held = vault.telegram.hold("sendDocument", "after", 1);
    const answer = WAYS.form(vault).catch(() => "no answer");
    await reach(held, answer);
    held.release();
    await Bun.sleep(delay);
    await vault.engine.kill();
    const answered = (await answer) === 200;

    await vault.engine.start();
    const published = (await vault.client.text(vault.node)) !== OLD;
    if (answered) expect(published).toBe(true); // A success that was reported is never lost.
    await expectAfterRestart(vault, published ? NEW : OLD, published ? 2 : 1, published ? 0 : 1);
  }, 60_000);

  test.each([["before", "before"], ["after", "after"]] as const)("%s Telegram deletes the old version keeps the new one", async (_, when) => {
    await using vault = await setup();
    expect(await WAYS.form(vault)).toBe(200);
    await vault.engine.stop();
    const held = vault.telegram.hold("deleteMessage", when);
    await vault.engine.start();
    await held.reached;
    await vault.engine.kill();
    await expectAfterRestart(vault, NEW, 2);
  }, 60_000);

  test("keeps the received parts of a dashboard upload", async () => {
    await using vault = await setup();
    const { client, engine } = vault, id = crypto.randomUUID();
    await stage(client, id, NEW, 600_000);
    await engine.kill();
    await engine.start();
    const { state, received } = await client.ok("GET", `/api/files/uploads/${id}`);
    expect([state, received]).toEqual(["receiving", 600_000]);
    await client.ok("PUT", `/api/files/uploads/${id}?offset=${received}`, NEW.slice(received));
    await engine.kill(); // Now everything has arrived, but nothing was published.
    await engine.start();
    await client.ok("POST", `/api/files/uploads/${id}/complete`);
    await client.finished(id);
    await expectAfterRestart(vault, NEW, 2);
  }, 60_000);

  test("while publishing a dashboard upload is reported, not left hanging", async () => {
    await using vault = await setup();
    const { client, engine, telegram } = vault, id = crypto.randomUUID();
    const held = telegram.hold("sendDocument", "before");
    await stage(client, id, NEW);
    await client.ok("POST", `/api/files/uploads/${id}/complete`);
    await held.reached;
    await engine.kill();
    await engine.start();
    expect((await client.ok("GET", `/api/files/uploads/${id}`)).state).toBe("failed");
  }, 60_000);
});

describe.concurrent("cancelling", () => {
  test.each(["dashboard", "form"] as const)("a %s upload between chunks keeps the old file", async (way) => {
    await using vault = await setup();
    const id = crypto.randomUUID(), held = vault.telegram.hold("sendDocument", "before", 1);
    const answer = WAYS[way](vault, id);
    await reach(held, answer);
    expect(await vault.client.ok("DELETE", `/api/files/uploads/${id}`)).toEqual({ status: "cancelled" });
    held.release();
    expect(await answer).toBe(409);
    await expectAfterRestart(vault, OLD, 1);
  }, 60_000);

  test.each([0, 2, 4, 7, 11, 16, 25, 40])("%d ms after the last reply tells the truth", async (delay) => {
    await using vault = await setup();
    const id = crypto.randomUUID(), held = vault.telegram.hold("sendDocument", "after", 1);
    const answer = WAYS.form(vault, id);
    await reach(held, answer);
    held.release();
    await Bun.sleep(delay);
    const { status } = await vault.client.ok("DELETE", `/api/files/uploads/${id}`);
    expect(status).toBeOneOf(["cancelled", "not_pending"]);
    expect([status, await answer]).toEqual([status, status === "cancelled" ? 409 : 200]);
    await expectAfterRestart(vault, status === "cancelled" ? OLD : NEW, status === "cancelled" ? 1 : 2);
  }, 60_000);

  test("an upload that has not arrived yet refuses it later", async () => {
    await using vault = await setup();
    const id = crypto.randomUUID();
    expect(await vault.client.ok("DELETE", `/api/files/uploads/${id}`)).toEqual({ status: "cancelled" });
    expect(await WAYS.form(vault, id)).toBe(409);
    await expectAfterRestart(vault, OLD, 1);
  }, 60_000);
});

describe.concurrent("while an upload is running", () => {
  /** Changes the vault after the first chunk was sent. The upload must then give up. */
  async function interrupted(vault: Setup, change: () => Promise<unknown>): Promise<void> {
    const held = vault.telegram.hold("sendDocument", "before", 1);
    const answer = WAYS.form(vault);
    await reach(held, answer);
    await change();
    held.release();
    expect(await answer).toBeOneOf([404, 409]);
  }

  test("a second upload of the same name wins, and the first one fails", async () => {
    await using vault = await setup();
    await interrupted(vault, () => vault.client.file("/Inbox", "file", "The second upload.\n"));
    await expectAfterRestart(vault, "The second upload.\n", 1);
  }, 60_000);

  test("a file moved to the trash stays there", async () => {
    await using vault = await setup();
    const { client, node } = vault;
    await interrupted(vault, () => client.ok("DELETE", `/api/files/${node.id}`));
    expect(await client.names("/Inbox")).toEqual([]);
    await client.ok("POST", `/api/files/restore/${node.id}`);
    await expectAfterRestart(vault, OLD, 1);
  }, 60_000);

  test("a renamed file keeps its contents", async () => {
    await using vault = await setup();
    const { client, node } = vault;
    await interrupted(vault, () => client.ok("POST", "/api/files/rename", { node_id: node.id, new_name: "renamed" }));
    expect(await client.names("/Inbox")).toEqual(["renamed"]);
    await client.ok("POST", "/api/files/rename", { node_id: node.id, new_name: "file" });
    await expectAfterRestart(vault, OLD, 1);
  }, 60_000);
});

describe.concurrent("while a file is being read", () => {
  test.each([
    ["replaced", ({ client }: Setup) => client.file("/Inbox", "file", "Another version.\n"), "Another version.\n"],
    ["deleted for good", async ({ client, node }: Setup) => {
      await client.ok("DELETE", `/api/files/${node.id}?permanent=true`);
      await client.file("/Inbox", "file", "Another file.\n");
    }, "Another file.\n"],
  ] as const)("it can be %s, and cleanup leaves the blobs the reader needs", async (_, change, content) => {
    await using vault = await setup();
    const { client, engine, telegram } = vault;
    expect(await WAYS.form(vault)).toBe(200);
    const needed = [...telegram.documents.keys()].slice(-2);
    await client.file("/Inbox", "spare");
    const spare = [...telegram.documents.keys()].at(-1)!;
    await engine.stop();

    // The first cleanup waits for the second getMe: one is part of starting, the next one precedes cleanup.
    const cleanup = telegram.hold("getMe", "before", 1);
    await engine.start();
    await cleanup.reached;
    await client.ok("POST", "/api/system/cache/clear");
    const download = telegram.hold("download", "before", 1);
    const reading = client.text(vault.node);
    await download.reached;
    await change(vault);
    // Queued last, so once this one is gone, cleanup has dealt with the blobs in use.
    const { items } = await client.ok("GET", "/api/files?path=/Inbox");
    await client.ok("DELETE", `/api/files/${items.find((item: { name: string }) => item.name === "spare").id}?permanent=true`);
    cleanup.release();
    for (let wait = 0; wait < 100 && telegram.documents.has(spare); wait++) await Bun.sleep(50);
    expect([spare, ...needed].map((id) => telegram.documents.has(id))).toEqual([false, true, true]);
    download.release();
    expect(await reading === NEW).toBe(true);
    await expectAfterRestart(vault, content, 1);
  }, 60_000);
});
