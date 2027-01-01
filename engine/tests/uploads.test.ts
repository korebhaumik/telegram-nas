/** What the contract tests can't force from outside. */
import { afterEach, describe, expect, test } from "bun:test";
import type { Upload } from "../telegram";
import { source } from "./source";
import { removeVaults, services } from "./vault";

const MIB = 1024 * 1024;
afterEach(removeVaults);
const collect = async (upload: Upload) => Buffer.concat(await Array.fromAsync(upload.read()));

describe("a resent chunk", () => {
  test("is the same, byte for byte, and under a nonce of its own", async () => {
    const { uploads, telegram } = services(), sent: Buffer[] = [], send = telegram.send.bind(telegram);
    telegram.send = async (upload, name, caption) => {
      sent.push(await collect(upload), await collect(upload));
      return send(upload, name, caption);
    };
    const node = await uploads.upload(source(new Uint8Array(4 * MIB)), "/Inbox", "zeros", "");
    expect(node.size).toBe(4 * MIB);
    expect([sent[0]!.equals(sent[1]!), sent[2]!.equals(sent[3]!), sent[0]!.equals(sent[2]!)]).toEqual([true, true, false]);
  });

  test("whose source changed is never sent", async () => {
    const { uploads, telegram, tree, store } = services(), content = new Uint8Array(2 * MIB);
    telegram.send = async (upload) => {
      await collect(upload);
      content[MIB + 5] = 1;
      await collect(upload); // The second segment now differs.
      return { fileId: "x", messageId: 1 };
    };
    await expect(uploads.upload(source(content), "/Inbox", "file", "")).rejects.toThrow("source changed");
    expect([tree.byPath("/Inbox/file"), store.all("SELECT * FROM upload_jobs")]).toEqual([null, []]);
  });
});

test("an upload whose blob was accepted too early is given up, and its blob cleaned", async () => {
  const { uploads, telegram, store } = services();
  telegram.send = async () => ({ fileId: "early", messageId: 7 });
  await expect(uploads.upload(source(new Uint8Array(5)), "/Inbox", "file", "")).rejects.toThrow();
  expect(store.all("SELECT tg_file_id FROM remote_cleanup")).toEqual([{ tg_file_id: "early" }]);
});
