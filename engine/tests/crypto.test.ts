/** Keys and chunks against the sample vaults in contract-tests/golden, which real Python engines wrote. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Chunk, openSegment, openSingle, sealedSize, sealSegment, SEGMENT_BYTES, segmentCount, segmentSpan, SINGLE } from "../chunks";
import { type Bytes, open, parseSalt, seal, VaultKeys } from "../crypto";

const GOLDEN = join(import.meta.dir, "../../contract-tests/golden");
const names = readdirSync(GOLDEN, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
const PASSWORD = "parity-fake-master-password";

describe.each(names)("the %s vault", (name) => {
  const info = JSON.parse(readFileSync(join(GOLDEN, name, "vault.json"), "utf8"));
  const database = Database.deserialize(readFileSync(join(GOLDEN, name, "vault.sqlite")));
  const rows = (sql: string, ...values: (string | number)[]) => database.query<any, (string | number)[]>(sql).all(...values);
  const keys = new VaultKeys(info.settings.NAS_MASTER_PASSWORD ?? PASSWORD, parseSalt(info.salt), info.settings.ENCRYPTION_MODE ?? "aes_256", info.settings.PBKDF2_ITERATIONS ? Number(info.settings.PBKDF2_ITERATIONS) : null);
  const hasFormats = rows("SELECT name FROM pragma_table_info('file_chunks')").some((column) => column.name === "format_version");

  test("decrypts to the original bytes", () => {
    for (const file of info.files as { path: string; sha256: string }[]) {
      const [node] = rows("SELECT * FROM file_nodes WHERE path = ?", file.path), digest = createHash("sha256");
      const key = node.encrypted_cek === null ? new Uint8Array(0) : keys.unwrap(node.encrypted_cek, node.cek_iv);
      for (const row of rows("SELECT * FROM file_chunks WHERE node_id = ? ORDER BY chunk_index", node.id)) {
        const chunk: Chunk = { ...row, format_version: hasFormats ? row.format_version : SINGLE }, sealed = readFileSync(join(GOLDEN, name, "documents", `${chunk.tg_message_id}.bin`));
        if (chunk.format_version === SINGLE) digest.update(openSingle(chunk, sealed, key));
        else for (let index = 0; index < segmentCount(chunk.plaintext_size); index++) {
          const { sealedStart, sealedLength } = segmentSpan(index, chunk.plaintext_size);
          digest.update(openSegment(key, chunk.iv, index, chunk.plaintext_size, sealed.subarray(sealedStart, sealedStart + sealedLength)));
        }
      }
      expect([file.path, digest.digest("hex")]).toEqual([file.path, file.sha256]);
    }
  });

  test("recognises its password, and its pinned settings as text", () => {
    const stored = Object.fromEntries(rows("SELECT key, value FROM system_metadata").map(({ key, value }) => [key, value]));
    if (stored.crypto_parameters) expect(keys.parameters).toBe(stored.crypto_parameters);
    if (stored.key_check) expect(() => keys.verifyCheck(stored.key_check)).not.toThrow();
    if (stored.key_check && keys.mode !== "none") expect(() => new VaultKeys("another password", keys.salt, keys.mode, keys.iterations).verifyCheck(stored.key_check)).toThrow();
  });
});

describe("segments", () => {
  const key = randomBytes(32), nonce = randomBytes(12), size = SEGMENT_BYTES + 10;
  const sealed = [SEGMENT_BYTES, 10].map((length, index) => {
    const { body, tag } = sealSegment(key, nonce, index, size, new Uint8Array(length).fill(index));
    return Buffer.concat([body, tag]);
  });

  test("add 16 bytes each, and open again", () => {
    expect(sealed[0]!.length + sealed[1]!.length).toBe(sealedSize(size));
    expect(openSegment(key, nonce, 1, size, sealed[1]!)).toEqual(Buffer.alloc(10, 1));
  });
  test("cannot be changed, moved, or passed off as the last one", () => {
    const changed = Buffer.from(sealed[0]!);
    changed[5]! ^= 1;
    expect(() => openSegment(key, nonce, 0, size, changed)).toThrow();
    expect(() => openSegment(key, nonce, 1, SEGMENT_BYTES * 2, sealed[0]!)).toThrow();
    expect(() => openSegment(key, nonce, 0, SEGMENT_BYTES, sealed[0]!)).toThrow();
  });
});

test("opening never returns data whose tag is wrong or cut short", () => {
  const key = randomBytes(16), nonce = randomBytes(12), sealed: Bytes = seal(key, nonce, Buffer.from("secret"), Buffer.from("label"));
  expect(open(key, nonce, sealed, Buffer.from("label")).toString()).toBe("secret");
  for (const bad of [sealed.subarray(0, -1), sealed.subarray(0, 10), new Uint8Array(0)]) expect(() => open(key, nonce, bad, Buffer.from("label"))).toThrow();
  expect(() => open(key, nonce, sealed)).toThrow();
});
