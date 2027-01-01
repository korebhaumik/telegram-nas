/** Uploads, downloads, ranges, headers, request errors and system routes. Recorded from the Python engine. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { Client } from "../client";
import { Engine } from "../harness";
import { fixedInPort } from "../known-bugs";

let engine: Engine, api: Client;
beforeAll(async () => {
  engine = await Engine.start({ UPLOAD_PART_MAX_MB: "1" });
  api = new Client(engine);
}, 60_000);
afterAll(() => engine[Symbol.asyncDispose]());

let folders = 0;
const folder = async () => (await api.mkdir(`/content-${++folders}`)).path;
const error = (status: number, detail: string) => ({ status, body: { detail } });

describe("single-request upload", () => {
  test("creates missing folders, then replaces in place with a new revision", async () => {
    const path = await folder();
    const first = await api.file(`${path}/new/folder`, "f", "one");
    const second = await api.file(`${path}/new/folder`, "f", "two!");
    expect(second).toMatchObject({ id: first.id, revision: 1, size: 4, created_at: first.created_at });
    expect(second.sha256_hash).not.toBe(first.sha256_hash);
    expect(await api.text(second)).toBe("two!");
  });

  test("stores an empty file", async () => {
    const node = await api.file(await folder(), "empty", "");
    expect(node).toMatchObject({ size: 0, chunks_count: 0, sha256_hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" });
    const response = await api.fetch(`/api/files/download/${node.id}`);
    expect([response.status, response.headers.get("content-length"), await response.text()]).toEqual([200, "0", ""]);
  });

  test("refuses bad destinations", async () => {
    const path = await folder();
    await api.mkdir(`${path}/dir`);
    await api.file(path, "f");
    expect(await api.upload(path, "dir", "x")).toEqual(error(409, "Destination is not an active regular file"));
    expect(await api.upload(`${path}/f`, "x", "x")).toEqual(error(400, "Parent is not a directory"));
    expect(await api.upload(path, "a\\b", "x")).toEqual(error(400, "Invalid file or directory name"));
    expect(await api.upload("/.trash", "x", "x")).toEqual(error(400, "Reserved path"));
    expect(await api.names(path)).toEqual(["dir", "f"]);
  });

  test("accepts an upload ID once, and never after it was cancelled", async () => {
    const path = await folder(), used = crypto.randomUUID(), cancelled = crypto.randomUUID();
    const refused = error(409, "Upload ID already used or cancelled");
    expect((await api.upload(path, "a", "x", { upload_id: used })).status).toBe(200);
    expect(await api.upload(path, "b", "x", { upload_id: used })).toEqual(refused);
    expect(await api.request("DELETE", `/api/files/uploads/${used}`)).toEqual({ status: 200, body: { status: "not_pending" } });
    expect(await api.request("DELETE", `/api/files/uploads/${cancelled}`)).toEqual({ status: 200, body: { status: "cancelled" } });
    expect(await api.upload(path, "c", "x", { upload_id: cancelled })).toEqual(refused);
    expect(await api.upload(path, "d", "x", { upload_id: "not valid!" })).toEqual(error(400, "Invalid upload ID"));
    expect(await api.names(path)).toEqual(["a"]);
  });
});

describe("resumable upload", () => {
  const open = async (size: number, extra: object = {}) => {
    const id = crypto.randomUUID();
    const session = await api.ok("POST", "/api/files/uploads", { upload_id: id, filename: "f", size, parent_path: await folder(), ...extra });
    return { id, session, url: `/api/files/uploads/${id}` };
  };

  test("takes ordered parts and publishes in the background", async () => {
    const { id, session, url } = await open(5);
    expect(session).toStrictEqual({ upload_id: id, state: "receiving", size: 5, received: 0, error: null, node: null, part_size: 8 * 1024 * 1024 });
    expect(await api.ok("PUT", `${url}?offset=0`, "ab")).toEqual({ upload_id: id, received: 2 });
    expect(await api.ok("GET", url)).toMatchObject({ state: "receiving", received: 2 });
    expect(await api.request("POST", `${url}/complete`)).toEqual(error(409, "Upload incomplete; resume at 2"));
    expect(await api.ok("PUT", `${url}?offset=2`, "cde")).toEqual({ upload_id: id, received: 5 });

    const complete = await api.request("POST", `${url}/complete`);
    expect(complete.status).toBe(202);
    expect(["publishing", "complete"]).toContain(complete.body.state);
    const done = await api.finished(id);
    expect(done).toMatchObject({ state: "complete", received: 5, error: null, node: { name: "f", size: 5 } });
    expect(await api.text(done.node)).toBe("abcde");

    expect((await api.request("POST", `${url}/complete`)).body).toEqual(done);
    expect(await api.request("PUT", `${url}?offset=5`, "x")).toEqual(error(409, "Upload session is no longer accepting parts"));
    expect(await api.ok("DELETE", url)).toEqual({ status: "not_pending" });
  });

  test("keeps its resume point when a part is wrong", async () => {
    const { url } = await open(3 * 1024 * 1024);
    await api.ok("PUT", `${url}?offset=0`, "ab");
    expect(await api.request("PUT", `${url}?offset=0`, "ab")).toEqual(error(409, "Part offset mismatch; resume at 2"));
    expect(await api.request("PUT", `${url}?offset=2`, "x".repeat(1024 * 1024 + 1))).toEqual(error(413, "Part exceeds the allowed size"));
    expect((await api.ok("GET", url)).received).toBe(2);
    const small = await open(2);
    expect((await api.request("PUT", `${small.url}?offset=0`, "abc")).status).toBe(413);
    expect((await api.ok("GET", small.url)).received).toBe(0);
  });

  test("keeps the bytes that arrived before a connection dropped", async () => {
    const { id, url } = await open(10);
    const { port } = new URL(engine.url);
    const socket = connect(Number(port), "127.0.0.1");
    socket.write(`PUT ${url}?offset=0 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 10\r\n\r\nabcd`);
    await Bun.sleep(300);
    socket.destroy();
    for (let tries = 0; tries < 100 && (await api.ok("GET", url)).received !== 4; tries++) await Bun.sleep(25);
    expect(await api.ok("PUT", `${url}?offset=4`, "efghij")).toEqual({ upload_id: id, received: 10 });
    await api.ok("POST", `${url}/complete`);
    expect(await api.text((await api.finished(id)).node)).toBe("abcdefghij");
  });

  test("forgets a cancelled session", async () => {
    const { url } = await open(5);
    expect(await api.ok("DELETE", url)).toEqual({ status: "cancelled" });
    expect(await api.request("GET", url)).toEqual(error(404, "Upload session not found or expired"));
  });

  test("refuses bad sessions", async () => {
    const { id } = await open(1);
    const start = (body: object) => api.request("POST", "/api/files/uploads", { upload_id: crypto.randomUUID(), filename: "f", size: 1, ...body });
    expect(await start({ upload_id: id })).toEqual(error(409, "Upload ID already used"));
    expect(await start({ upload_id: "../x" })).toEqual(error(400, "Invalid upload ID"));
    expect(await start({ filename: "a/b" })).toEqual(error(400, "Invalid file or directory name"));
    expect(await start({ size: -1 })).toEqual(error(400, "Invalid upload size"));
    expect(await start({ size: 1e17 })).toEqual(error(507, "Not enough free disk space to stage this upload"));
  });
});

describe("download", () => {
  const get = (id: number | string, init?: RequestInit, route = "download") => api.fetch(`/api/files/${route}/${id}`, init);

  test("sends complete, hardened headers, and the same ones for HEAD", async () => {
    const node = await api.publish(await folder(), "f.bin", "hello", "application/x-test");
    for (const method of ["GET", "HEAD"]) {
      const response = await get(node.id, { method });
      expect(response.status).toBe(200);
      expect(Object.fromEntries(response.headers)).toMatchObject({
        "content-type": "application/x-test", "content-length": "5", "accept-ranges": "bytes", etag: `"${node.id}-0-${node.sha256_hash}"`,
        "content-disposition": "attachment; filename=\"f.bin\"; filename*=UTF-8''f.bin",
        "cache-control": "private, no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
        "content-security-policy": "sandbox; default-src 'none'",
      });
      expect(await response.text()).toBe(method === "GET" ? "hello" : "");
    }
  });

  test.each<[string, number, string, string | null]>([
    ["bytes=1-2", 206, "el", "bytes 1-2/5"],
    ["bytes=-2", 206, "lo", "bytes 3-4/5"],
    ["bytes=-99", 206, "hello", "bytes 0-4/5"],
    ["bytes=3-", 206, "lo", "bytes 3-4/5"],
    ["bytes=0-99", 206, "hello", "bytes 0-4/5"],
    ["bytes=0-1,3-4", 200, "hello", null],
    ["bytes=5-", 416, "", "bytes */5"],
    ["bytes=-0", 416, "", "bytes */5"],
    ["bytes=3-1", 416, "", "bytes */5"],
    ["bytes=-", 416, "", "bytes */5"],
    ["items=0-1", 416, "", "bytes */5"],
  ])("answers Range: %s with %i", async (range, status, body, contentRange) => {
    const node = await api.file(await folder(), "f", "hello");
    for (const method of ["GET", "HEAD"]) {
      const response = await get(node.id, { method, headers: { Range: range } });
      expect([response.status, response.headers.get("content-range"), response.headers.get("content-length")]).toEqual([status, contentRange, String(body.length)]);
      expect(await response.text()).toBe(method === "GET" ? body : "");
    }
  });

  test("reads ranges across 1 MiB boundaries", async () => {
    const content = Buffer.alloc(2 * 1024 * 1024 + 100, "0123456789abcdefg");
    const { body } = await api.upload(await folder(), "f", content);
    const from = 1024 * 1024 - 3, to = 2 * 1024 * 1024 + 3;
    const response = await get(body.node.id, { headers: { Range: `bytes=${from}-${to}` } });
    expect(Buffer.from(await response.arrayBuffer()).equals(content.subarray(from, to + 1))).toBe(true);
  });

  test("honours If-Range only for the current version", async () => {
    const path = await folder(), node = await api.file(path, "f", "hello");
    const etag = (await get(node.id)).headers.get("etag")!;
    const conditional = () => get(node.id, { headers: { Range: "bytes=0-0", "If-Range": etag } });
    expect((await conditional()).status).toBe(206);
    await api.file(path, "f", "other");
    const changed = await conditional();
    expect([changed.status, await changed.text()]).toEqual([200, "other"]);
  });

  test("pins a revision", async () => {
    const path = await folder(), node = await api.file(path, "f", "one");
    await api.file(path, "f", "two");
    expect(await (await get(`${node.id}?revision=1`)).text()).toBe("two");
    expect(await api.request("GET", `/api/files/download/${node.id}?revision=0`)).toEqual(error(409, "File changed; refresh the directory before reading it"));
    for (const bad of ["x", "-1", "", "1".repeat(21)]) expect(await api.request("GET", `/api/files/download/${node.id}?revision=${bad}`)).toEqual(error(400, "Invalid revision"));
  });

  const disposition = async (id: number, route: string, query = "") => (await get(`${id}${query}`, {}, route)).headers.get("content-disposition")!.split(";")[0];

  test("shows safe types inline on request, but never active documents", async () => {
    const path = await folder();
    const image = await api.publish(path, "a.png", "x", "image/png");
    expect([await disposition(image.id, "download"), await disposition(image.id, "download", "?inline=true"), await disposition(image.id, "stream")]).toEqual(["attachment", "inline", "inline"]);
    for (const type of ["text/html", "image/svg+xml", "application/xhtml+xml"]) {
      const node = await api.publish(path, "page", "<b>", type);
      expect([type, await disposition(node.id, "stream"), await disposition(node.id, "download", "?inline=true")]).toEqual([type, "attachment", "attachment"]);
    }
  });

  // The Python engine compares the type exactly, so "text/html;charset=utf-8" is shown inline.
  // The CSP sandbox header still applies.
  fixedInPort("never shows active documents inline when their type has parameters", async () => {
    const path = await folder();
    for (const type of ["text/html;charset=utf-8", "Text/HTML ; charset=utf-8", "image/svg+xml;x=y"]) {
      const node = await api.publish(path, `${crypto.randomUUID()}.bin`, "x", type);
      expect([type, await disposition(node.id, "stream")]).toEqual([type, "attachment"]);
    }
  });

  test("encodes awkward file names", async () => {
    const node = await api.publish(await folder(), "é\"q' (1).txt", "x");
    expect((await get(node.id)).headers.get("content-disposition")).toBe("attachment; filename=\"__q' (1).txt\"; filename*=UTF-8''%C3%A9%22q%27%20%281%29.txt");
  });

  test.each([["a.png", "image/png"], ["a.jpg", "image/jpeg"], ["a.mp4", "video/mp4"], ["a.mp3", "audio/mpeg"], ["a.pdf", "application/pdf"],
    ["a.json", "application/json"], ["a.txt", "text/plain; charset=utf-8"], ["a.unknown-type", "application/octet-stream"]])("guesses a missing type: %s is %s", async (name, type) => {
    const node = await api.publish(await folder(), name, "x");
    expect(node.mime_type).toBe("application/octet-stream");
    expect((await get(node.id)).headers.get("content-type")).toBe(type);
  });

  test("answers 404 for folders and unknown files", async () => {
    for (const id of [1, 999999, -1]) expect(await api.request("GET", `/api/files/download/${id}`)).toEqual(error(404, "File not found"));
  });
});

describe("malformed requests", () => {
  // Wording comes from the framework and may change; the status and the field it names may not.
  test.each<[string, string, unknown, string | number]>([
    ["POST", "/api/files/mkdir", {}, "path"],
    ["POST", "/api/files/mkdir", { path: 5 }, "path"],
    ["POST", "/api/files/mkdir", { path: null }, "path"],
    ["POST", "/api/files/rename", { node_id: "abc", new_name: "x" }, "node_id"],
    ["POST", "/api/files/move", { node_id: 1.5, target_dir_id: 1 }, "node_id"],
    ["POST", "/api/files/uploads", { upload_id: "a", filename: "f" }, "size"],
    ["GET", "/api/files?parent_id=x", undefined, "parent_id"],
    ["GET", "/api/files?trash=maybe", undefined, "trash"],
    ["GET", "/api/files/search", undefined, "q"],
    ["GET", "/api/files/download/x", undefined, "node_id"],
    ["PUT", "/api/files/uploads/a?offset=-1", "x", "offset"],
    ["PUT", "/api/files/uploads/a", "x", "offset"],
  ])("%s %s %j names the bad field", async (method, path, body, field) => {
    const answer = await api.request(method, path, body);
    expect(answer.status).toBe(422);
    expect(answer.body.detail[0].loc.at(-1)).toBe(field);
    expect(answer.body.detail[0].msg).toBeString();
  });

  test("rejects a broken or missing body, and ignores unknown fields", async () => {
    expect((await api.request("POST", "/api/files/mkdir", "{")).status).toBe(422);
    expect((await api.request("POST", "/api/files/mkdir")).status).toBe(422);
    expect((await api.request("POST", "/api/files/mkdir", { path: await folder(), extra: 1 })).status).toBe(200);
  });

  test("distinguishes unknown routes from unsupported methods", async () => {
    expect((await api.fetch("/api/unknown")).status).toBe(404);
    expect(await api.request("PUT", "/api/files/download/1")).toEqual(error(405, "Method Not Allowed"));
  });
});

describe("system", () => {
  test("reports health without details", async () => {
    expect(await api.request("GET", "/api/system/health")).toEqual({ status: 200, body: { status: "ok", service: "telegram-nas", telegram: true } });
  });

  test("counts what is stored, and clears only the cache", async () => {
    const before = await api.ok("GET", "/api/system/stats");
    expect(before).toMatchObject({
      status: "online", uptime_seconds: expect.any(Number),
      config: { chunk_size_mb: 19, encryption_mode: "aes_256", pbkdf2_iterations: 100_000, mock_storage: true, legacy_oversized_chunks: 0, maintenance_error: null,
        webdav_enabled: true, webdav_url: "/webdav", webdav_mount_path: "/webdav", webdav_standalone_port: false, webdav_port: 8081, watcher_enabled: false },
    });
    const path = await folder(), kept = await api.file(path, "kept", "hello"), trashed = await api.file(path, "trashed", "x");
    await api.ok("DELETE", `/api/files/${trashed.id}`);
    const { storage, cache } = await api.ok("GET", "/api/system/stats");
    expect(storage).toStrictEqual({
      total_files: before.storage.total_files + 1, total_directories: before.storage.total_directories + 1, total_bytes: before.storage.total_bytes + 5,
      total_chunks: before.storage.total_chunks + 2, trash_items: before.storage.trash_items + 1, pending_remote_cleanup: before.storage.pending_remote_cleanup,
    });
    expect(cache).toStrictEqual({
      cached_chunks_count: before.cache.cached_chunks_count + 2, cached_bytes: before.cache.cached_bytes + 5 + 1 + 2 * 16,
      max_cache_bytes: 5 * 1024 ** 3, protected_legacy_chunks: 0,
    });
    expect(await api.ok("POST", "/api/system/cache/clear")).toEqual({ status: "success", message: "Chunk cache cleared" });
    expect((await api.ok("GET", "/api/system/stats")).cache).toMatchObject({ cached_chunks_count: 0, cached_bytes: 0 });
    expect(await api.text(kept)).toBe("hello");
  });
});
