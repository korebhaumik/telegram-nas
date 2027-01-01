import { afterEach, expect, test } from "bun:test";
import { timestamp } from "../db";
import { source } from "./source";
import { removeVaults, services } from "./vault";

afterEach(removeVaults);

test("cleanup deletes a blob only when nothing needs it", async () => {
  const { uploads, telegram, tree, changes, store, cleanup, reader } = services(), deleted: string[] = [];
  const remove = telegram.delete.bind(telegram);
  telegram.delete = (fileId, messageId) => (deleted.push(fileId), remove(fileId, messageId));
  const due = () => store.run("UPDATE remote_cleanup SET next_attempt_at = NULL"), pass = () => (due(), cleanup.run(new AbortController().signal));
  const queued = () => store.get<{ count: number }>("SELECT count(*) AS count FROM remote_cleanup")!.count;
  const node = await uploads.upload(source(new Uint8Array(5)), "/Inbox", "file", ""), [chunk] = tree.chunks(node.id);

  changes.queueCleanup([chunk!]); // A mistake, which must not cost the file.
  await pass();
  expect([deleted, queued()]).toEqual([[], 0]);

  const open = reader.open(node.id);
  changes.remove(node.id, true);
  await pass();
  expect([deleted, queued()]).toEqual([[], 1]);
  open[Symbol.dispose]();

  store.insert("backup_references", { snapshot_id: "s", tg_file_id: chunk!.tg_file_id, tg_message_id: 1 });
  await pass();
  expect([deleted, queued()]).toEqual([[], 0]);

  store.run("DELETE FROM backup_references");
  const manifest = JSON.stringify([{ tg_file_id: chunk!.tg_file_id }]);
  store.insert("upload_jobs", { id: "j", target_path: "/x", encrypted_cek: new Uint8Array(0), cek_iv: new Uint8Array(0), mime_type: "", status: "uploading", manifest, updated_at: timestamp() });
  changes.queueCleanup([chunk!]);
  await pass();
  expect([deleted, queued()]).toEqual([[], 0]);

  store.run("DELETE FROM upload_jobs");
  changes.queueCleanup([chunk!]);
  await pass();
  expect([deleted, queued()]).toEqual([[chunk!.tg_file_id], 0]);
});
