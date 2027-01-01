/**
 * WebDAV as Finder, Windows and rclone use it. Recorded from the Python engine, which relies on WsgiDAV.
 *
 * Where Python departs from the standard without harm, either answer passes (see MADE). Where it is wrong,
 * the test holds the right behaviour: a todo for Python, but mandatory for every other engine (see fixedInPort).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { connect } from "node:net";
import { Client } from "../client";
import { FakeTelegram } from "../fake-telegram";
import { Engine } from "../harness";
import { fixedInPort } from "../known-bugs";

const USER = "nasuser", PASSWORD = "parity-fake-webdav-password";
const LOGIN = { Authorization: `Basic ${btoa(`${USER}:${PASSWORD}`)}` };
/** The standard asks for 201 when COPY or MOVE creates something; Python always says 204. */
const MADE = [201, 204];

interface Reply {
  status: number;
  headers: Record<string, string | undefined>;
  text: string;
}

function dav(engine: Engine, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Reply> {
  const { hostname, port } = new URL(engine.url);
  return new Promise((resolve, reject) => {
    const outgoing = request({ hostname, port, method, path: `/webdav${path}`, headers: { ...LOGIN, ...headers }, agent: false }, async (response) => {
      let text = "";
      for await (const part of response) text += part;
      resolve({ status: response.statusCode!, headers: response.headers as Reply["headers"], text });
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

/** Sends exactly these bytes, then drops the connection. Returns what the engine answered. */
function raw(engine: Engine, head: string, body = ""): Promise<string> {
  return new Promise((resolve) => {
    let answer = "";
    const socket = connect(Number(new URL(engine.url).port), "127.0.0.1", async () => {
      socket.write(`${head}\r\nHost: 127.0.0.1\r\nAuthorization: ${LOGIN.Authorization}\r\n\r\n${body}`);
      await Bun.sleep(300);
      socket.destroy();
      await Bun.sleep(300); // Time for the engine to act on the lost connection.
      resolve(answer);
    });
    socket.on("data", (data) => (answer += data));
    socket.on("error", () => {});
  });
}

interface Entry {
  href: string;
  /** Properties found, by name, as inner XML. */
  found: Record<string, string>;
  missing: string[];
}

/** Reads a multistatus answer, whichever prefix the engine gives the DAV: namespace. */
function entries(xml: string): Entry[] {
  const prefix = /xmlns:(\w+)="DAV:"/.exec(xml)?.[1];
  const plain = prefix ? xml.replaceAll(`<${prefix}:`, "<").replaceAll(`</${prefix}:`, "</") : xml;
  return [...plain.matchAll(/<response>(.*?)<\/response>/gs)].map(([, response]) => {
    const entry: Entry = { href: /<href>(.*?)<\/href>/s.exec(response!)![1]!, found: {}, missing: [] };
    for (const [, block] of response!.matchAll(/<propstat>(.*?)<\/propstat>/gs)) {
      const ok = /<status>HTTP\/1.1 200/.test(block!);
      const props = /<prop>(.*)<\/prop>/s.exec(block!)?.[1] ?? "";
      for (const [, name, inner] of props.matchAll(/<([\w:-]+)[^>]*?(?:\/>|>(.*?)<\/\1>)/gs)) ok ? (entry.found[name!] = inner ?? "") : entry.missing.push(name!);
    }
    return entry;
  });
}

let engine: Engine, api: Client;
beforeAll(async () => {
  engine = await Engine.start();
  api = new Client(engine);
}, 60_000);
afterAll(() => engine?.[Symbol.asyncDispose]());

let folders = 0;
async function folder(): Promise<string> {
  const path = `/dav-${++folders}`;
  expect((await dav(engine, "MKCOL", path)).status).toBe(201);
  return path;
}
const status = async (method: string, path: string, headers?: Record<string, string>, body?: string) => (await dav(engine, method, path, headers, body)).status;
const read = async (path: string) => {
  const reply = await dav(engine, "GET", path);
  return reply.status === 200 ? reply.text : reply.status;
};
const to = (path: string, extra: Record<string, string> = {}) => ({ Destination: `${engine.url}/webdav${path}`, ...extra });
const list = async (path: string, depth = "1") => entries((await dav(engine, "PROPFIND", path, { Depth: depth })).text);

describe("login", () => {
  const md5 = (text: string) => createHash("md5").update(text).digest("hex");
  const digest = (challenge: string, uri: string, { password = PASSWORD, method = "PROPFIND" } = {}) => {
    const realm = /realm="([^"]*)"/.exec(challenge)![1]!, nonce = /nonce="([^"]*)"/.exec(challenge)![1]!;
    const response = md5(`${md5(`${USER}:${realm}:${password}`)}:${nonce}:00000001:abc:auth:${md5(`${method}:${uri}`)}`);
    return { Authorization: `Digest username="${USER}", realm="${realm}", nonce="${nonce}", uri="${uri}", algorithm=MD5, qop=auth, nc=00000001, cnonce="abc", response="${response}"` };
  };
  const challenge = async () => String((await dav(engine, "PROPFIND", "/", { Authorization: "", Depth: "0" })).headers["www-authenticate"]);

  test("offers Digest first, with the quality of protection Finder expects", async () => {
    expect((await dav(engine, "OPTIONS", "/", { Authorization: "" })).status).toBe(401);
    expect(await challenge()).toMatch(/^Digest realm="\/", nonce="[^"]+", algorithm=MD5, qop="auth"$/);
    expect(await challenge()).not.toBe(await challenge());
  });

  test("accepts the right password by Digest or Basic, and nothing else", async () => {
    const attempt = (headers: Record<string, string>) => status("PROPFIND", "/", { Depth: "0", ...headers });
    expect(await attempt(digest(await challenge(), "/webdav/"))).toBe(207);
    expect(await attempt(LOGIN)).toBe(207);
    expect(await attempt(digest(await challenge(), "/webdav/", { password: "wrong" }))).toBe(401);
    expect(await attempt(digest(await challenge(), "/webdav/", { method: "GET" }))).toBe(401);
    expect(await attempt(digest(await challenge(), "/webdav/other"))).toBe(401);
    expect(await attempt({ Authorization: "Digest nonsense" })).toBe(401);
    const wrong = await dav(engine, "PROPFIND", "/", { Authorization: `Basic ${btoa("admin:parity-fake-web-password")}` });
    expect([wrong.status, wrong.headers["www-authenticate"]]).toEqual([401, 'Basic realm="/"']);
  });
});

describe("discovery", () => {
  test("announces locking support, without which Finder mounts read-only", async () => {
    const { status: code, headers } = await dav(engine, "OPTIONS", "/");
    expect([code, headers.dav?.replaceAll(" ", ""), headers["ms-author-via"]]).toEqual([200, "1,2", "DAV"]);
    for (const method of ["GET", "HEAD", "PROPFIND", "PROPPATCH", "DELETE", "COPY", "MOVE", "LOCK", "UNLOCK"]) expect(headers.allow).toContain(method);
    expect((await dav(engine, "OPTIONS", "/missing")).headers.allow).toMatch(/PUT.*MKCOL|MKCOL.*PUT/);
  });

  test("describes files and folders", async () => {
    const path = await folder(), name = "a b&é#1.txt", encoded = "a%20b%26%C3%A9%231.txt";
    await status("PUT", `${path}/${encoded}`, { "Content-Type": "text/x-test" }, "hello");
    const reply = await dav(engine, "PROPFIND", path, { Depth: "1" });
    expect([reply.status, reply.headers["content-type"]?.toLowerCase()]).toEqual([207, "application/xml; charset=utf-8"]);

    const [self, file, ...rest] = entries(reply.text);
    expect(rest).toEqual([]);
    expect(self!.href).toBe(`/webdav${path}/`);
    expect(self!.found).toMatchObject({ displayname: path.slice(1), resourcetype: expect.stringMatching(/^<collection ?\/>$/) });
    expect(self!.found.getcontentlength).toBeUndefined();
    expect(file!.href).toBe(`/webdav${path}/${encoded}`);
    const node = (await api.ok("GET", `/api/files?path=${path}`)).items[0];
    expect(node.name).toBe(name);
    expect(file!.found).toMatchObject({
      displayname: "a b&amp;é#1.txt", resourcetype: "", getcontentlength: "5", getcontenttype: "text/x-test",
      creationdate: node.created_at.replace(/(\.\d+)?\+00:00$/, "Z"), getlastmodified: new Date(node.updated_at).toUTCString(),
    });
    expect(file!.found.getetag).toContain(`${node.id}-0-${node.sha256_hash}`);
    for (const entry of [self!, file!]) expect(entry.found.supportedlock).toContain("exclusive");
  });

  test("honours Depth and the properties asked for", async () => {
    const path = await folder();
    await status("MKCOL", `${path}/sub`);
    await status("PUT", `${path}/sub/f`, {}, "x");
    const hrefs = async (depth: string) => (await list(path, depth)).map((entry) => entry.href);
    expect(await hrefs("0")).toEqual([`/webdav${path}/`]);
    expect(await hrefs("1")).toEqual([`/webdav${path}/`, `/webdav${path}/sub/`]);
    expect((await hrefs("infinity")).sort()).toEqual([`/webdav${path}/`, `/webdav${path}/sub/`, `/webdav${path}/sub/f`]);

    const ask = '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><getcontentlength/><unknown/></prop></propfind>';
    const [only] = entries((await dav(engine, "PROPFIND", `${path}/sub/f`, { Depth: "0" }, ask)).text);
    expect([only!.found, only!.missing]).toEqual([{ getcontentlength: "1" }, ["unknown"]]);
  });

  test("refuses missing paths and dangerous XML", async () => {
    expect(await status("PROPFIND", "/missing", { Depth: "0" })).toBe(404);
    for (const bad of ["<a><b></a>", '<!DOCTYPE p [<!ENTITY x SYSTEM "file:///etc/passwd">]><propfind xmlns="DAV:"><prop><a>&x;</a></prop></propfind>']) {
      const reply = await dav(engine, "PROPFIND", "/", { Depth: "0" }, bad);
      expect(reply.status).toBe(400);
      expect(reply.text).not.toContain("root:");
    }
  });
});

describe("reading", () => {
  test("sends a file with its size, version and range support", async () => {
    const path = `${await folder()}/f`;
    const etag = (await dav(engine, "PUT", path, {}, "hello")).headers.etag!;
    for (const method of ["GET", "HEAD"]) {
      const reply = await dav(engine, method, path);
      expect(reply).toMatchObject({ status: 200, text: method === "GET" ? "hello" : "", headers: { "content-length": "5", "accept-ranges": "bytes", etag } });
      expect(Date.parse(reply.headers["last-modified"]!)).toBeWithin(Date.now() - 60_000, Date.now() + 1000);
    }
    expect(await status("GET", path, { "If-None-Match": etag })).toBe(304);
    expect(await status("GET", `${path}-missing`)).toBe(404);
  });

  test("answers single ranges", async () => {
    const path = `${await folder()}/f`;
    const etag = (await dav(engine, "PUT", path, {}, "hello")).headers.etag!;
    for (const [range, text, span] of [["bytes=1-2", "el", "1-2"], ["bytes=-2", "lo", "3-4"], ["bytes=3-", "lo", "3-4"], ["bytes=0-99", "hello", "0-4"]] as const) {
      const reply = await dav(engine, "GET", path, { Range: range });
      expect([range, reply.status, reply.text, reply.headers["content-range"], reply.headers["content-length"]]).toEqual([range, 206, text, `bytes ${span}/5`, String(text.length)]);
    }
    expect(await status("GET", path, { Range: "bytes=5-" })).toBe(416);
    expect(await status("GET", path, { Range: "bytes=0-1", "If-Range": etag })).toBe(206);
    expect(await status("GET", path, { Range: "bytes=0-1", "If-Range": '"old"' })).toBe(200);
  });

  test("reads ranges across 1 MiB boundaries", async () => {
    const path = `${await folder()}/big`, content = "0123456789abcdefg".repeat(130_000);
    await status("PUT", path, {}, content);
    const reply = await dav(engine, "GET", path, { Range: "bytes=1048570-2097160" });
    expect(reply.text === content.slice(1048570, 2097161)).toBe(true);
  });
});

describe("writing", () => {
  test("creates, then replaces, and the API agrees", async () => {
    const path = await folder();
    const first = await dav(engine, "PUT", `${path}/f`, {}, "one");
    const second = await dav(engine, "PUT", `${path}/f`, {}, "two!");
    expect([first.status, second.status]).toEqual([201, 204]);
    expect(first.headers.etag).not.toBe(second.headers.etag);
    expect((await api.ok("GET", `/api/files?path=${path}`)).items).toMatchObject([{ name: "f", size: 4, revision: 1 }]);
    expect(await status("PUT", `${path}/empty`, {}, "")).toBe(201);
    expect(await read(`${path}/empty`)).toBe("");
  });

  test("accepts Finder's chunked uploads and Expect: 100-continue", async () => {
    const path = await folder();
    const answer = await raw(engine, `PUT /webdav${path}/f HTTP/1.1\r\nTransfer-Encoding: chunked\r\nX-Expected-Entity-Length: 5`, "3\r\nhel\r\n2\r\nlo\r\n0\r\n\r\n");
    expect(answer).toStartWith("HTTP/1.1 201");
    expect(await read(`${path}/f`)).toBe("hello");
    expect(await raw(engine, `PUT /webdav${path}/g HTTP/1.1\r\nExpect: 100-continue\r\nContent-Length: 2`)).toStartWith("HTTP/1.1 100");
  });

  test("honours conditions", async () => {
    const path = `${await folder()}/f`, etag = (await dav(engine, "PUT", path, {}, "one")).headers.etag!;
    expect(await status("PUT", path, { "If-Match": '"old"' }, "x")).toBe(412);
    expect(await status("PUT", path, { "If-None-Match": "*" }, "x")).toBe(412);
    expect(await read(path)).toBe("one");
    expect(await status("PUT", path, { "If-Match": etag }, "two")).toBe(204);
  });

  test("refuses bad destinations", async () => {
    const path = await folder();
    await status("PUT", `${path}/f`, {}, "x");
    expect(await status("MKCOL", path)).toBe(405);
    expect(await status("MKCOL", `${path}/f`)).toBe(405);
    expect(await status("MKCOL", `${path}/no/deeper`)).toBe(409);
    expect(await status("MKCOL", `${path}/with-body`, {}, "x")).toBe(415);
    expect(await status("PUT", path, {}, "x")).toBe(405);
    expect(await status("PUT", `${path}/no/f`, {}, "x")).toBe(409);
    for (const bad of ["a%5Cb", "a%01b", "n".repeat(256)]) expect(await status("PUT", `${path}/${bad}`, {}, "x")).toBe(400);
    expect(await status("PROPFIND", "/.trash", { Depth: "0" })).toBe(400);
    expect(await raw(engine, "GET /webdav/%2e%2e/%2e%2e/etc/passwd HTTP/1.1")).toStartWith("HTTP/1.1 400");
    expect(await api.names(path)).toEqual(["f"]);
  });

  test("keeps composed and decomposed names apart", async () => {
    const path = await folder(), nfd = encodeURIComponent("é".normalize("NFD")), nfc = encodeURIComponent("é".normalize("NFC"));
    await status("PUT", `${path}/${nfd}`, {}, "x");
    expect([await read(`${path}/${nfd}`), await read(`${path}/${nfc}`)]).toEqual(["x", 404]);
  });

  test("deletes for good, skipping the trash", async () => {
    const path = await folder();
    await status("PUT", `${path}/f`, {}, "x");
    const [node] = (await api.ok("GET", `/api/files?path=${path}`)).items;
    expect(await status("DELETE", path)).toBe(204);
    expect([await status("DELETE", path), await read(`${path}/f`)]).toEqual([404, 404]);
    expect((await api.request("POST", `/api/files/restore/${node.id}`)).status).toBe(404);
  });
});

describe("uploads cut off partway", () => {
  const PART = "P".repeat(70_000), SIZE = 5_000_000;
  const ENDINGS = ["close", "half-close", "reset"] as const;

  /** Sends part of a body, loses the connection, and gives the engine time to react. */
  function cut(own: Engine, head: string, body: string, ending: (typeof ENDINGS)[number]): Promise<void> {
    return new Promise((resolve) => {
      const socket = connect(Number(new URL(own.url).port), "127.0.0.1", async () => {
        socket.write(`${head}\r\nHost: 127.0.0.1\r\nAuthorization: ${LOGIN.Authorization}\r\n\r\n${body}`);
        await Bun.sleep(300);
        if (ending === "close") socket.destroy();
        else if (ending === "reset") socket.resetAndDestroy();
        else socket.end();
        await Bun.sleep(700);
        socket.destroy();
        resolve();
      });
      socket.on("data", () => {});
      socket.on("error", () => {});
    });
  }

  /** Replaces one file and creates another with every kind of cut. Nothing may change, now or after cleanup. */
  async function survives(kinds: string[], send: (own: Engine, kind: string, name: string, ending: (typeof ENDINGS)[number]) => Promise<void>): Promise<void> {
    await using telegram = await FakeTelegram.start();
    await using own = await Engine.start(telegram.settings);
    const client = new Client(own), cases = kinds.flatMap((kind) => ENDINGS.map((ending) => ({ kind, ending, name: `${kind}-${ending}` })));
    for (const { name } of cases) await client.file("/Inbox", name, `original ${name}`);
    await Promise.all(cases.flatMap(({ kind, ending, name }) => [send(own, kind, name, ending), send(own, kind, `new-${name}`, ending)]));

    await own.stop();
    await own.start(); // Cleanup runs at startup, and the cleared cache forces reads from Telegram.
    await Bun.sleep(1000);
    await client.ok("POST", "/api/system/cache/clear");
    const { items } = await client.ok("GET", "/api/files?path=/Inbox");
    const contents = await Promise.all(items.map(async (item: { id: number; name: string; revision: number }) => [item.name, item.revision, await client.text(item)]));
    expect(contents.sort()).toEqual(cases.map(({ name }) => [name, 0, `original ${name}`]).sort());
    await own.stop();
    expect(await own.audit()).toEqual([]);
  }

  // The Python engine publishes whatever arrived, then deletes the old version from Telegram.
  fixedInPort("keep the old file over WebDAV", () => survives(["length", "chunked", "finder"], (own, kind, name, ending) => {
    const size = { length: `Content-Length: ${SIZE}`, chunked: "Transfer-Encoding: chunked", finder: `Transfer-Encoding: chunked\r\nX-Expected-Entity-Length: ${SIZE}` }[kind]!;
    const body = kind === "length" ? PART : `${PART.length.toString(16)}\r\n${PART}\r\n`;
    return cut(own, `PUT /webdav/Inbox/${name} HTTP/1.1\r\n${size}`, body, ending);
  }), 60_000);

  // Finder announces the size of a chunked upload in a header of its own.
  fixedInPort("are noticed when they end properly but too early", async () => {
    const path = `${await folder()}/f`;
    await status("PUT", path, {}, "one");
    const answer = await raw(engine, `PUT /webdav${path} HTTP/1.1\r\nTransfer-Encoding: chunked\r\nX-Expected-Entity-Length: 9`, "3\r\ntwo\r\n0\r\n\r\n");
    expect(answer).toStartWith("HTTP/1.1 400");
    expect(await read(path)).toBe("one");
  });

  test("keep the old file in dashboard uploads", () => survives(["length", "chunked"], (own, kind, name, ending) => {
    const form = `--b\r\nContent-Disposition: form-data; name="parent_path"\r\n\r\n/Inbox\r\n--b\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n\r\n${PART}`;
    const size = kind === "length" ? `Content-Length: ${SIZE}` : "Transfer-Encoding: chunked";
    const body = kind === "length" ? form : `${form.length.toString(16)}\r\n${form}\r\n`;
    return cut(own, `POST /api/files/upload HTTP/1.1\r\nContent-Type: multipart/form-data; boundary=b\r\n${size}`, body, ending);
  }), 60_000);
});

describe("copy and move", () => {
  async function tree(): Promise<string> {
    const path = await folder();
    for (const sub of ["/a", "/a/sub"]) await status("MKCOL", path + sub);
    await status("PUT", `${path}/a/sub/f`, {}, "deep");
    return path;
  }

  test("copies a tree, or only the folder with Depth: 0", async () => {
    const path = await tree();
    expect(await status("COPY", `${path}/a`, to(`${path}/b`))).toBeOneOf(MADE);
    await status("PUT", `${path}/a/sub/f`, {}, "changed");
    expect(await read(`${path}/b/sub/f`)).toBe("deep");
    expect(await status("COPY", `${path}/a`, to(`${path}/c`, { Depth: "0" }))).toBeOneOf(MADE);
    expect((await list(`${path}/c`)).length).toBe(1);
  });

  test("keeps a copy readable after its source is purged", async () => {
    await using telegram = await FakeTelegram.start();
    await using own = await Engine.start(telegram.settings);
    await dav(own, "PUT", "/a", {}, "shared");
    await dav(own, "PUT", "/alone", {}, "x");
    await dav(own, "COPY", "/a", { Destination: "/webdav/b" });
    for (const path of ["/a", "/alone"]) expect((await dav(own, "DELETE", path)).status).toBe(204);
    await own.stop();
    await own.start(); // Cleanup runs at startup.
    for (let tries = 0; tries < 100 && telegram.documents.size > 1; tries++) await Bun.sleep(50);
    await new Client(own).ok("POST", "/api/system/cache/clear");
    expect([telegram.documents.size, (await dav(own, "GET", "/b")).text]).toEqual([1, "shared"]);
  }, 60_000);

  test("moves keep the file's identity", async () => {
    const path = await tree();
    const before = (await api.ok("GET", `/api/files?path=${path}/a/sub`)).items[0];
    expect(await status("MOVE", `${path}/a`, to(`${path}/A`))).toBeOneOf(MADE); // Renaming by case alone must work.
    expect((await api.ok("GET", `/api/files?path=${path}/A/sub`)).items).toMatchObject([{ id: before.id, sha256_hash: before.sha256_hash }]);
    expect(await status("PROPFIND", `${path}/a`, { Depth: "0" })).toBe(404);
  });

  test("replaces the destination unless Overwrite is F", async () => {
    const path = await tree();
    await status("PUT", `${path}/f`, {}, "file");
    for (const method of ["COPY", "MOVE"]) expect(await status(method, `${path}/f`, to(`${path}/a`, { Overwrite: "F" }))).toBe(412);
    expect(await read(`${path}/a/sub/f`)).toBe("deep");
    expect(await status("COPY", `${path}/f`, to(`${path}/a`))).toBe(204);
    expect([await read(`${path}/a`), await read(`${path}/a/sub/f`)]).toEqual(["file", 404]);
    expect(await status("MOVE", `${path}/f`, to(`${path}/a`))).toBe(204);
    expect(await api.names(path)).toEqual(["a"]);
  });

  test("refuses loops and never damages the source", async () => {
    const path = await tree();
    for (const method of ["COPY", "MOVE"]) {
      expect(await status(method, `${path}/a`, to(`${path}/a`))).toBe(403);
      expect(await status(method, `${path}/a`, to(`${path}/a/sub/x`))).toBe(403);
      expect(await status(method, `${path}/a/sub`, to(`${path}/a`))).toBeOneOf([400, 403]);
      expect(await status(method, `${path}/a`, to(`${path}/no/parent`))).toBe(409);
      expect(await status(method, `${path}/a`)).toBe(400);
    }
    expect(await read(`${path}/a/sub/f`)).toBe("deep");
  });

  test("accepts only destinations on this server", async () => {
    const path = await tree(), from = `${path}/a`;
    expect(await status("MOVE", from, { Destination: `http://elsewhere.example/webdav${path}/b` })).toBe(502);
    expect(await status("MOVE", from, { Destination: `${engine.url}/other${path}/b` })).toBe(502);
    expect(await status("MOVE", from, { Destination: `/webdav${path}/b` })).toBeOneOf(MADE);
    // Behind an HTTPS proxy, clients name the public address.
    const proxied = { Host: "nas.home", "X-Forwarded-Proto": "https", Destination: `https://nas.home/webdav${path}/c%20d` };
    expect(await status("MOVE", `${path}/b`, proxied)).toBeOneOf(MADE);
    expect(await read(`${path}/c%20d/sub/f`)).toBe("deep");
  });
});

describe("locks", () => {
  const info = (scope: string) => `<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:${scope}/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>me</D:href></D:owner></D:lockinfo>`;
  const lock = (path: string, { scope = "exclusive", ...headers }: Record<string, string> = {}) => dav(engine, "LOCK", path, { Depth: "0", ...headers }, info(scope));
  async function locked(path: string, options?: Record<string, string>): Promise<string> {
    const reply = await lock(path, options);
    expect(reply.status).toBe(200);
    expect(reply.headers["lock-token"]).toMatch(/^<opaquelocktoken:[^>]+>$/);
    return reply.headers["lock-token"]!;
  }

  test("keep a file from being changed without the token", async () => {
    const path = await folder(), file = `${path}/f`;
    for (const name of ["f", "other"]) await status("PUT", `${path}/${name}`, {}, "one");
    const token = await locked(file, { Timeout: "Second-60" });
    const [entry] = await list(file, "0");
    expect(entry!.found.lockdiscovery).toContain(token.slice(1, -1));
    expect(entry!.found.lockdiscovery).toMatch(/Second-(60|5\d)/);

    expect(await status("PUT", file, {}, "x")).toBe(423);
    expect(await status("DELETE", file)).toBe(423);
    expect(await status("MOVE", file, to(`${path}/g`))).toBe(423);
    expect(await status("COPY", `${path}/other`, to(file))).toBe(423);
    for (const scope of ["exclusive", "shared"]) expect((await lock(file, { scope })).status).toBe(423);
    expect(await status("PUT", file, { If: "(<opaquelocktoken:wrong>)" }, "x")).toBe(412);
    expect(await read(file)).toBe("one");

    for (const If of [`(${token})`, `<${engine.url}/webdav${file}> (${token})`, `</webdav${file}> (${token})`]) expect(await status("PUT", file, { If }, "two")).toBe(204);
    expect((await dav(engine, "LOCK", file, { If: `(${token})`, Timeout: "Second-90" })).text).toMatch(/Second-(90|8\d)/);
    expect(await status("UNLOCK", file, { "Lock-Token": "<opaquelocktoken:wrong>" })).toBe(409);
    expect(await status("UNLOCK", file, { "Lock-Token": token })).toBe(204);
    expect(await status("PUT", file, {}, "three")).toBe(204);
  });

  test("do not follow a copy", async () => {
    const path = await folder();
    await status("PUT", `${path}/f`, {}, "x");
    await locked(`${path}/f`);
    expect(await status("COPY", `${path}/f`, to(`${path}/copy`))).toBeOneOf(MADE);
    expect(await status("PUT", `${path}/copy`, {}, "y")).toBe(204);
  });

  test("on a folder cover what is inside it", async () => {
    const path = await folder(), token = await locked(path, { Depth: "infinity" });
    expect(await status("PUT", `${path}/f`, {}, "x")).toBe(423);
    expect(await status("MKCOL", `${path}/sub`)).toBe(423);
    expect(await status("PUT", `${path}/f`, { If: `<${engine.url}/webdav${path}> (${token})` }, "x")).toBe(201);
  });

  test("on a file stop its folder from moving", async () => {
    const path = await folder();
    await status("MKCOL", `${path}/a`);
    await status("PUT", `${path}/a/f`, {}, "x");
    await locked(`${path}/a/f`);
    expect(await status("MOVE", `${path}/a`, to(`${path}/b`))).toBe(423);
    expect(await read(`${path}/a/f`)).toBe("x");
  });

  test("can be shared, and run out", async () => {
    const path = `${await folder()}/f`;
    await status("PUT", path, {}, "x");
    for (let i = 0; i < 2; i++) await locked(path, { scope: "shared", Timeout: "Second-1" });
    expect((await lock(path)).status).toBe(423);
    expect(await status("PUT", path, {}, "y")).toBe(423);
    await Bun.sleep(1500);
    expect(await status("PUT", path, {}, "y")).toBe(204);
  });

  // The Python engine reports the file as locked, yet deletes it with everything else.
  fixedInPort("on a file stop its folder from being deleted", async () => {
    const path = await folder();
    await status("PUT", `${path}/f`, {}, "x");
    await locked(`${path}/f`);
    expect(await status("DELETE", path)).toBeOneOf([207, 423]);
    expect(await read(`${path}/f`)).toBe("x");
  });

  // The Python engine answers 500, but still records a lock that blocks the name.
  fixedInPort("can reserve a name that does not exist yet", async () => {
    const path = `${await folder()}/new`, reply = await lock(path);
    expect(reply.status).toBe(201);
    expect(await status("PUT", path, {}, "x")).toBe(423);
    expect(await status("PUT", path, { If: `(${reply.headers["lock-token"]})` }, "x")).toBeOneOf(MADE);
  });
});

describe("operating system files", () => {
  test("are accepted but never stored", async () => {
    const path = await folder();
    for (const name of [".DS_Store", "._f", ".localized", "Thumbs.db", "desktop.ini"]) {
      expect(await status("PUT", `${path}/${name}`, {}, "junk")).toBeOneOf(MADE);
      expect(await status("PROPFIND", `${path}/${name}`, { Depth: "0" })).toBe(207);
      expect(await read(`${path}/${name}`)).toBe("");
    }
    expect(await list(path)).toHaveLength(1);
    expect(await api.names(path, "&include_hidden=true")).toEqual([]);
  });

  test("stored by other means stay out of listings", async () => {
    const path = await folder();
    await api.file(path, ".DS_Store");
    await api.file(path, ".hidden");
    expect((await list(path)).map((entry) => entry.found.displayname)).toEqual([path.slice(1), ".hidden"]);
  });

  // The Python engine answers 500, because the placeholder is still there afterwards.
  fixedInPort("can be deleted", async () => {
    expect(await status("DELETE", `${await folder()}/.DS_Store`)).toBe(204);
  });
});

test("PROPPATCH answers for each property and leaves the file alone", async () => {
  const path = `${await folder()}/f`, etag = (await dav(engine, "PUT", path, {}, "x")).headers.etag;
  const body = '<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><D:getetag>forged</D:getetag></D:prop></D:set></D:propertyupdate>';
  const reply = await dav(engine, "PROPPATCH", path, {}, body);
  expect([reply.status, entries(reply.text)[0]!.missing]).toEqual([207, ["getetag"]]);
  expect((await dav(engine, "HEAD", path)).headers.etag).toBe(etag);
});
