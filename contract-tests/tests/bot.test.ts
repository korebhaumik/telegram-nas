/** The admin bot: what it answers, whom it ignores, and how attachments reach /Inbox. */
import { describe, expect, test } from "bun:test";
import { Client } from "../client";
import { FakeTelegram } from "../fake-telegram";
import { Engine, type Settings } from "../harness";

const ADMIN = 4242, STRANGER = 6666;

async function setup(settings: Settings = {}) {
  const stack = new AsyncDisposableStack();
  const telegram = stack.use(await FakeTelegram.start());
  const engine = stack.use(await Engine.start({ ...telegram.settings, TELEGRAM_ADMIN_USER_ID: String(ADMIN), ...settings }));
  /** Sends a message, and waits until the bot has written `count` more, the last of them matching `final`. */
  const ask = async (message: object, count = 1, final = /./): Promise<string[]> => {
    const before = telegram.chat.length, deadline = Date.now() + 15_000;
    telegram.receive(ADMIN, message);
    while (telegram.chat.length < before + count || !final.test(telegram.chat.at(-1)!.text)) {
      if (Date.now() > deadline) throw new Error(`The bot did not answer: ${JSON.stringify(telegram.chat.slice(before))}`);
      await Bun.sleep(20);
    }
    return telegram.chat.slice(before).map((sent) => sent.text);
  };
  return { telegram, engine, client: new Client(engine), ask, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

describe.concurrent("the admin bot", () => {
  test("answers commands about the vault", async () => {
    await using env = await setup();
    const { client, ask } = env;
    await client.mkdir("/Inbox/Docs");
    await client.file("/Inbox", "a<b>&'.txt", "hello");
    expect((await ask({ text: "/help" }))[0]).toContain("/search term");
    expect((await ask({ text: "/status" }))[0]).toMatch(/^Files: 1\nBytes: 5\nChunks: 1\nEncryption: aes_256\nPending remote cleanup: 0$/);
    expect((await ask({ text: "/ls /Inbox" }))[0]).toBe("<b>/Inbox</b>\n📁 Docs (0 bytes)\n📄 a&lt;b&gt;&amp;&#x27;.txt (5 bytes)\n");
    expect((await ask({ text: "/ls@parity_fake_bot" }))[0]).toStartWith("<b>/</b>\n📁 Inbox");
    expect((await ask({ text: "/ls /missing" }))[0]).toBe("Directory not found");
    expect((await ask({ text: "/search DOCS" }))[0]).toBe("<code>/Inbox/Docs</code>\n");
    expect((await ask({ text: "/search zzz" }))[0]).toBe("No matches\n");
    expect((await ask({ text: "/search" }))[0]).toBe("Usage: /search term");
  }, 60_000);

  test("splits long lists into several messages", async () => {
    await using env = await setup();
    for (let i = 0; i < 30; i++) await env.client.mkdir(`/Inbox/${"n".repeat(200)}${i}`);
    const pages = await env.ask({ text: "/ls /Inbox" }, 2);
    expect(Math.max(...pages.map((page) => page.length))).toBeLessThanOrEqual(3600);
    expect(pages.join("").match(/📁/g)).toHaveLength(30);
  }, 60_000);

  test("does nothing for anybody else", async () => {
    await using env = await setup();
    const { telegram, client, ask } = env;
    for (const message of [{ text: "/status" }, { text: "/ls /" }, { document: { ...telegram.attach(new Uint8Array(5)), file_name: "evil.txt" } }]) telegram.receive(STRANGER, message);
    telegram.receive(ADMIN, { text: "/status@another_bot" });
    telegram.receive(STRANGER, { text: "/start" });
    await ask({ text: "/help" }, 2);
    expect(telegram.chat.map((sent) => sent.text.slice(0, 12)).sort()).toEqual(["<b>Telegram ", "Unauthorized"]);
    expect(await client.names("/Inbox")).toEqual([]);
  }, 60_000);

  test("stores attachments encrypted in /Inbox", async () => {
    await using env = await setup();
    const { telegram, client, ask, engine } = env;
    const content = "attachment text ".repeat(100_000); // More than one segment.
    const file = telegram.attach(new TextEncoder().encode(content));
    expect(await ask({ document: { ...file, file_name: "note.txt", mime_type: "text/plain" } }, 1, /^Stored/)).toEqual([`Stored <code>/Inbox/note.txt</code> (${content.length} bytes). Storage mode: aes_256.`]);
    const photo = telegram.attach(new Uint8Array([1, 2, 3]));
    await ask({ photo: [telegram.attach(new Uint8Array(1)), photo] }, 1, /^Stored/);

    const { items } = await client.ok("GET", "/api/files?path=/Inbox");
    expect(items.map((item: { name: string; mime_type: string; size: number }) => [item.name, item.mime_type, item.size]))
      .toEqual([[`attachment_${photo.file_unique_id}.jpg`, "image/jpeg", 3], ["note.txt", "text/plain", content.length]]);
    expect(await client.text(items[1]) === content).toBe(true);
    for (const document of telegram.documents.values()) expect(Buffer.from(document.bytes).includes("attachment text")).toBe(false);
    await engine.stop();
    expect(await engine.audit()).toEqual([]);
  }, 60_000);

  test("refuses what it cannot store, and carries on", async () => {
    await using env = await setup();
    const { telegram, client, ask } = env;
    const small = telegram.attach(new Uint8Array(5));
    expect((await ask({ document: { ...small, file_size: 30_000_000, file_name: "big" } }))[0]).toContain("Attachment exceeds BOT_ATTACHMENT_MAX_MB");
    expect((await ask({ document: { ...small, file_name: "a/b" } }, 1, /^Upload failed/))[0]).toBe("Upload failed: Invalid file or directory name");
    telegram.fail("getUpdates", { kind: "refuse", status: 409, description: "Conflict: terminated by other getUpdates request" });
    await ask({ document: { ...small, file_name: "fine" } }, 1, /^Stored/);
    expect(await client.names("/Inbox")).toEqual(["fine"]);
  }, 60_000);
});
