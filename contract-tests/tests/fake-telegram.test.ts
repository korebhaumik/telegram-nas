import { describe, expect, test } from "bun:test";
import { DOWNLOAD_LIMIT, FakeTelegram } from "../fake-telegram";
import { Engine } from "../harness";

const MIB = 1024 * 1024;
const SEALED_SEGMENT = MIB + 16; // Chunk format 2: each 1 MiB segment carries its own tag.

function sample(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += 65536) crypto.getRandomValues(bytes.subarray(at, Math.min(size, at + 65536)));
  return bytes;
}

const post = (engine: Engine, name: string, content: Uint8Array<ArrayBuffer> | string) => {
  const form = new FormData();
  form.set("file", new File([content], name));
  form.set("parent_path", "/Inbox");
  return fetch(`${engine.url}/api/files/upload`, { method: "POST", body: form });
};
async function upload(engine: Engine, name: string, content: Uint8Array<ArrayBuffer> | string): Promise<number> {
  const response = await post(engine, name, content);
  expect(response.status).toBe(200);
  return ((await response.json()) as { node: { id: number } }).node.id;
}
const download = (engine: Engine, id: number, headers: Record<string, string> = {}) => fetch(`${engine.url}/api/files/download/${id}`, { headers });
const bytesOf = async (response: Response) => new Uint8Array(await response.arrayBuffer());
/** Forces the next read to come from Telegram. */
const clearCache = async (engine: Engine) => expect((await fetch(`${engine.url}/api/system/cache/clear`, { method: "POST" })).status).toBe(200);

async function setup() {
  const stack = new AsyncDisposableStack();
  const telegram = stack.use(await FakeTelegram.start());
  const engine = stack.use(await Engine.start(telegram.settings));
  return { telegram, engine, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}
async function until(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

describe.concurrent("an engine using Telegram", () => {
  test("stores only encrypted data and reads it back", async () => {
    await using env = await setup();
    const { telegram, engine } = env;
    const content = new TextEncoder().encode("plaintext marker ".repeat(200_000)); // 4 segments
    const id = await upload(engine, "secret-name.txt", content);

    const [stored] = [...telegram.documents.values()];
    expect(telegram.documents.size).toBe(1);
    expect(stored!.bytes.length).toBe(content.length + 4 * 16);
    expect(Buffer.from(stored!.bytes).includes("plaintext marker")).toBe(false);
    expect(JSON.stringify(telegram.calls.map((call) => [call.method, call.params.caption]))).not.toContain("secret-name");

    await clearCache(engine);
    expect(Bun.hash(await bytesOf(await download(engine, id)))).toBe(Bun.hash(content));
    expect(telegram.callsTo("download")).toHaveLength(1);
    await engine.stop();
    expect(await engine.audit()).toEqual([]);
  }, 60_000);

  test("splits large files into chunks Telegram lets bots download", async () => {
    await using env = await setup();
    const { telegram, engine } = env;
    await upload(engine, "large.bin", sample(20 * MIB));
    const sizes = [...telegram.documents.values()].map((document) => document.bytes.length);
    expect(sizes).toEqual([19 * SEALED_SEGMENT, SEALED_SEGMENT]);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(DOWNLOAD_LIMIT);
  }, 60_000);

  test("waits out a rate limit and stores the chunk once", async () => {
    await using env = await setup();
    const { telegram, engine } = env;
    const content = sample(3 * MIB);
    telegram.fail("sendDocument", { kind: "rateLimit", seconds: 1 });
    const started = performance.now();
    const id = await upload(engine, "limited.bin", content);
    expect(performance.now() - started).toBeGreaterThanOrEqual(1000);
    expect(telegram.documents.size).toBe(1);

    // Resending must repeat the same bytes: different data under the same nonce breaks AES-GCM.
    const [first, second, ...rest] = telegram.callsTo("sendDocument").map((call) => Bun.hash(call.params.document as Uint8Array));
    expect(rest).toEqual([]);
    expect(second).toBe(first!);
    await clearCache(engine);
    expect(Bun.hash(await bytesOf(await download(engine, id)))).toBe(Bun.hash(content));
  }, 60_000);

  test("keeps the old file, and does not resend, when the reply to an upload is lost", async () => {
    await using env = await setup();
    const { telegram, engine } = env;
    const id = await upload(engine, "report.txt", "old version");
    telegram.fail("sendDocument", { kind: "dropReply" });
    expect((await post(engine, "report.txt", "new version")).status).toBe(502);

    expect(telegram.callsTo("sendDocument")).toHaveLength(2);
    // Telegram kept the second document, but the engine never learned its ID: a known limit.
    expect(telegram.documents.size).toBe(2);
    await clearCache(engine);
    expect(await (await download(engine, id)).text()).toBe("old version");
    await engine.stop();
    expect(await engine.audit()).toEqual([]);
  }, 60_000);

  test("resumes a cut download from the first segment it has not verified", async () => {
    await using env = await setup();
    const { telegram, engine } = env;
    const content = sample(4 * MIB);
    const id = await upload(engine, "cut.bin", content);
    await clearCache(engine);
    telegram.fail("download", { kind: "cut", afterBytes: 2.5 * SEALED_SEGMENT });
    expect(Bun.hash(await bytesOf(await download(engine, id)))).toBe(Bun.hash(content));

    const last = 4 * SEALED_SEGMENT - 1;
    expect(telegram.callsTo("download").map((call) => call.range)).toEqual([`bytes=0-${last}`, `bytes=${2 * SEALED_SEGMENT}-${last}`]);
  }, 60_000);

  test("fetches only the segments a range covers", async () => {
    await using env = await setup();
    const { telegram, engine } = env;
    const content = sample(4 * MIB);
    const id = await upload(engine, "range.bin", content);
    await clearCache(engine);
    const range = { Range: `bytes=${2 * MIB + 5}-${2 * MIB + 9}` };
    for (const ignoreRange of [false, true]) {
      if (ignoreRange) telegram.fail("download", { kind: "ignoreRange" });
      const response = await download(engine, id, range);
      expect(response.status).toBe(206);
      expect(await bytesOf(response)).toEqual(content.slice(2 * MIB + 5, 2 * MIB + 10));
    }
    expect(telegram.callsTo("download").map((call) => call.range)).toEqual(Array(2).fill(`bytes=${2 * SEALED_SEGMENT}-${3 * SEALED_SEGMENT - 1}`));
  }, 60_000);

  test("never releases a segment that was altered in storage", async () => {
    await using env = await setup();
    const { telegram, engine } = env;
    const content = sample(3 * MIB);
    const id = await upload(engine, "altered.bin", content);

    await clearCache(engine);
    telegram.fail("download", { kind: "corrupt", at: 10 });
    expect((await download(engine, id)).status).toBe(422);

    // Later segments fail after the headers are sent: the client gets a short, still correct, file.
    telegram.fail("download", { kind: "corrupt", at: SEALED_SEGMENT + 10 });
    const response = await download(engine, id);
    let received = 0;
    await expect((async () => {
      for await (const part of response.body!) {
        expect(Buffer.compare(part, content.subarray(received, received + part.length))).toBe(0);
        received += part.length;
      }
    })()).rejects.toThrow();
    expect(received).toBeLessThanOrEqual(MIB);
    expect(telegram.unusedFaults).toBe(0);
  }, 60_000);

  test("hides a deleted file at once and retries when Telegram refuses the deletion", async () => {
    await using env = await setup();
    const { telegram, engine } = env;
    const id = await upload(engine, "old.txt", "old");
    const kept = await upload(engine, "kept.txt", "kept");
    telegram.fail("deleteMessage", { kind: "refuse", status: 400, description: "Bad Request: message can't be deleted for everyone" });
    expect((await fetch(`${engine.url}/api/files/${id}?permanent=true`, { method: "DELETE" })).status).toBe(200);
    expect((await download(engine, id)).status).toBe(404);

    // Cleanup runs at startup, then every minute; restarting avoids the wait.
    await engine.stop();
    await engine.start();
    await until("the refused deletion", () => telegram.callsTo("deleteMessage").length === 1);
    expect(telegram.documents.size).toBe(2);
    await Bun.sleep(2500); // The first retry is due after 2 seconds.
    await engine.stop();
    await engine.start();
    await until("the retried deletion", () => telegram.documents.size === 1);
    expect(telegram.callsTo("deleteMessage").map((call) => call.params.message_id)).toEqual([1, 1]);
    await clearCache(engine);
    expect(await (await download(engine, kept)).text()).toBe("kept");
  }, 60_000);
});

describe("the fake itself", () => {
  const call = async (telegram: FakeTelegram, method: string, params: object, token = telegram.settings.TELEGRAM_BOT_TOKEN) => {
    const response = await fetch(`${telegram.url}/bot${token}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) });
    const { ok, description, parameters } = (await response.json()) as { ok: boolean; description?: string; parameters?: object };
    return { status: response.status, ok, description, parameters };
  };

  test("rejects wrong tokens, chats, files and methods", async () => {
    await using telegram = await FakeTelegram.start();
    expect(await call(telegram, "getMe", {}, "999:other")).toMatchObject({ status: 401, description: "Unauthorized" });
    expect(await call(telegram, "getChat", { chat_id: -5 })).toMatchObject({ status: 400, description: "Bad Request: chat not found" });
    expect(await call(telegram, "getFile", { file_id: "nope" })).toMatchObject({ status: 400 });
    expect(await call(telegram, "deleteMessage", { chat_id: -1001, message_id: 7 })).toMatchObject({ status: 400 });
    expect(await call(telegram, "getNothing", {})).toMatchObject({ status: 404 });
  });

  test("uses queued faults in order, then recovers", async () => {
    await using telegram = await FakeTelegram.start();
    telegram.fail("getMe", { kind: "rateLimit", seconds: 3 }, { kind: "refuse", status: 500, description: "Internal" });
    expect(await call(telegram, "getMe", {})).toMatchObject({ status: 429, parameters: { retry_after: 3 } });
    expect(telegram.unusedFaults).toBe(1);
    expect(await call(telegram, "getMe", {})).toMatchObject({ status: 500 });
    expect(await call(telegram, "getMe", {})).toMatchObject({ status: 200, ok: true });
  });

  test("refuses to hand out files over the bot download limit", async () => {
    await using telegram = await FakeTelegram.start();
    const form = new FormData();
    form.set("chat_id", "-1001");
    form.set("document", new File([new Uint8Array(DOWNLOAD_LIMIT + 1)], "big.bin"));
    const sent = (await (await fetch(`${telegram.url}/bot${telegram.settings.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: "POST", body: form })).json()) as { result: { document: { file_id: string } } };
    expect(await call(telegram, "getFile", { file_id: sent.result.document.file_id })).toMatchObject({ status: 400, description: "Bad Request: file is too big" });
  });

  test("rejects a download fault on another method", async () => {
    await using telegram = await FakeTelegram.start();
    telegram.fail("getMe", { kind: "cut", afterBytes: 1 });
    expect((await call(telegram, "getMe", {})).description).toContain("only applies to downloads");
  });
});
