/**
 * Login, sessions, trusted origins and hosts, login limits and CORS. Recorded from the Python engine.
 *
 * Requests here set headers that fetch() forbids or merges, so they use node:http. Each test gets its own
 * client address through X-Forwarded-For, which keeps failed logins in one test from blocking another.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { connect } from "node:net";
import { FakeTelegram } from "../fake-telegram";
import { Engine, type Settings } from "../harness";

const PASSWORD = "parity-fake-web-password";
const DAV_PASSWORD = "parity-fake-webdav-password";
const ORIGINS: Settings = {
  CORS_ORIGINS: '["https://dash.example","https://nas.example:8443"]',
  CORS_ORIGIN_REGEX: "https://[a-z]+\\.preview\\.example",
};
const MAX_FAILURES = 10;

type Headers = Record<string, string | string[]>;
interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

function send(engine: Engine, method: string, path: string, headers: Headers = {}, body?: string): Promise<Reply> {
  const { hostname, port } = new URL(engine.url);
  return new Promise((resolve, reject) => {
    const outgoing = request({ hostname, port, method, path, headers, agent: false }, async (response) => {
      let text = "";
      for await (const part of response) text += part;
      resolve({ status: response.statusCode!, headers: response.headers, text });
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

const basic = (username: string, password: string) => ({ Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` });
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const GOOD = basic("admin", PASSWORD), WRONG = basic("admin", "wrong");
let clients = 0;
/** A client address that no other test uses. */
const from = (address = `198.51.100.${++clients}`) => ({ "X-Forwarded-For": address });
const detail = (reply: Reply) => [reply.status, (JSON.parse(reply.text) as { detail: string }).detail];

const LIST = "/api/files?path=/Inbox";
const LOGIN_REQUIRED = [401, "Authentication required"];
const BAD_ORIGIN = [403, "Untrusted request origin"];
const BAD_HOST = [403, "Untrusted host name. Use localhost or an IP address, add this address to CORS_ORIGINS, or set WEB_AUTH_ENABLED=true"];
const BLOCKED = [429, "Too many failed sign-ins. Try again in 5 min."];

const mkdir = (engine: Engine, headers: Headers) =>
  send(engine, "POST", "/api/files/mkdir", { "Content-Type": "application/json", ...headers }, '{"path":"/made"}');
async function fail(engine: Engine, address: string, times = MAX_FAILURES): Promise<void> {
  for (let i = 0; i < times; i++) expect((await send(engine, "GET", LIST, { ...from(address), ...WRONG })).status).toBe(401);
}
async function signIn(engine: Engine): Promise<{ access_token: string; media_token: string; expires_in: number }> {
  const reply = await send(engine, "POST", "/api/auth/session", { ...from(), ...GOOD });
  expect(reply.status).toBe(200);
  return JSON.parse(reply.text);
}

/** `secured` asks for a login; `open` runs without one, as a default local install does. */
let secured: Engine, open: Engine;
beforeAll(async () => {
  [secured, open] = await Promise.all([Engine.start({ ...ORIGINS, WEB_AUTH_ENABLED: "true" }), Engine.start(ORIGINS)]);
}, 60_000);
afterAll(() => Promise.all([secured, open].map((engine) => engine?.[Symbol.asyncDispose]())));

describe("password login", () => {
  test("asks for a login on every API route except GET health", async () => {
    for (const [method, path] of [
      ["GET", LIST], ["GET", "/api/files/search?q=a"], ["GET", "/api/files/trash/1"], ["GET", "/api/files/download/1"], ["HEAD", "/api/files/stream/1"],
      ["POST", "/api/files/mkdir"], ["POST", "/api/files/rename"], ["POST", "/api/files/move"], ["POST", "/api/files/upload"], ["POST", "/api/files/restore/1"],
      ["DELETE", "/api/files/2"], ["POST", "/api/files/uploads"], ["GET", "/api/files/uploads/a"], ["PUT", "/api/files/uploads/a?offset=0"],
      ["POST", "/api/files/uploads/a/complete"], ["DELETE", "/api/files/uploads/a"], ["GET", "/api/system/stats"], ["POST", "/api/system/cache/clear"],
      ["POST", "/api/auth/session"], ["POST", "/api/system/health"], ["GET", "/%61pi/files"], ["GET", "/api/unknown"],
    ] as const) {
      const reply = await send(secured, method, path, from());
      expect([method, path, reply.status]).toEqual([method, path, 401]);
      expect(reply.headers["www-authenticate"]).toBe('Basic realm="Telegram NAS", charset="UTF-8"');
      if (method !== "HEAD") expect(detail(reply)).toEqual(LOGIN_REQUIRED);
    }
    const health = await send(secured, "GET", "/api/system/health", from());
    expect([health.status, JSON.parse(health.text)]).toEqual([200, { status: "ok", service: "telegram-nas", telegram: true }]);
  });

  test("accepts only the exact username and password", async () => {
    const encoded = GOOD.Authorization.slice("Basic ".length);
    for (const Authorization of [`Basic ${encoded}`, `bAsIc ${encoded}`, `Basic   ${encoded}`]) {
      expect((await send(secured, "GET", LIST, { ...from(), Authorization })).status).toBe(200);
    }
    for (const wrong of [WRONG, basic("Admin", PASSWORD), basic("admin", `${PASSWORD} `), basic("admin", ""), basic("nasuser", DAV_PASSWORD), { Authorization: "Digest username=\"admin\"" }]) {
      expect(detail(await send(secured, "GET", LIST, { ...from(), ...wrong }))).toEqual(LOGIN_REQUIRED);
    }
  });

  test.each(["Basic", "Basic !!!", `Basic ${btoa("no-colon")}`, `Basic ${Buffer.from([0xff, 0x3a, 0x41]).toString("base64")}`])("refuses the malformed header %j", async (Authorization) => {
    expect(detail(await send(secured, "GET", LIST, { ...from(), Authorization }))).toEqual([401, "Invalid Basic credentials"]);
  });

  test("is not needed, or checked, when login is off", async () => {
    for (const headers of [{}, WRONG, { Authorization: "Basic !!!" }]) expect((await send(open, "GET", LIST, { ...from(), ...headers })).status).toBe(200);
  });
});

test("refuses to start a real vault with a short password", async () => {
  // Mock mode skips this check, so these engines use the fake Telegram server.
  await using telegram = await FakeTelegram.start();
  const names = ["NAS_MASTER_PASSWORD", "WEB_PASSWORD", "WEBDAV_PASSWORD"];
  // Let every engine finish before checking any, so a failure can't leave one running.
  const outcomes = await Promise.all(names.map((name) => Engine.start({ ...telegram.settings, WEB_AUTH_ENABLED: "true", [name]: "fake-short" })
    .then(async (engine) => (await engine[Symbol.asyncDispose](), "started"), (error: Error) => error.message)));
  names.forEach((name, index) => expect(outcomes[index]).toMatch(new RegExp(`unique ${name} of at least 12 characters`)));
}, 60_000);

describe("sessions", () => {
  test("trade a password for tokens that renew themselves", async () => {
    const session = await signIn(secured);
    expect(session).toStrictEqual({ access_token: expect.any(String), media_token: expect.any(String), expires_in: 8 * 3600 });
    for (const scheme of ["Bearer", "bearer"]) {
      expect((await send(secured, "GET", LIST, { ...from(), Authorization: `${scheme} ${session.access_token}` })).status).toBe(200);
    }
    expect((await send(secured, "POST", "/api/auth/session", { ...from(), ...bearer(session.access_token) })).status).toBe(200);
  });

  test("refuse a token with any character changed", async () => {
    const { access_token: token } = await signIn(secured);
    for (let at = 0; at < token.length; at += 5) {
      const altered = token.slice(0, at) + (token[at] === "a" ? "b" : "a") + token.slice(at + 1);
      expect(detail(await send(secured, "GET", LIST, { ...from(), ...bearer(altered) }))).toEqual(LOGIN_REQUIRED);
    }
    for (const altered of ["", token.slice(0, -1), `${token}.x`, token.split(".")[0]!]) {
      expect((await send(secured, "GET", LIST, { ...from(), ...bearer(altered) })).status).toBe(401);
    }
  });

  test("limit media tokens to reading file contents through the URL", async () => {
    const { access_token, media_token } = await signIn(secured);
    const form = '--b\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nhello\r\n--b--\r\n';
    const upload = await send(secured, "POST", "/api/files/upload", { ...from(), ...bearer(access_token), "Content-Type": "multipart/form-data; boundary=b" }, form);
    const { id } = (JSON.parse(upload.text) as { node: { id: number } }).node;
    const status = async (method: string, path: string, headers: Headers = {}) => (await send(secured, method, path, { ...from(), ...headers })).status;

    for (const route of ["download", "stream"]) {
      for (const method of ["GET", "HEAD"]) expect(await status(method, `/api/files/${route}/${id}?access_token=${media_token}`)).toBe(200);
      // Session tokens in a URL would leak full access through history and logs.
      expect(await status("GET", `/api/files/${route}/${id}?access_token=${access_token}`)).toBe(401);
    }
    expect(await status("GET", `${LIST}&access_token=${media_token}`)).toBe(401);
    expect(await status("DELETE", `/api/files/${id}?access_token=${media_token}`)).toBe(401);
    expect(await status("PUT", `/api/files/download/${id}?access_token=${media_token}`)).toBe(401);
    expect(await status("GET", LIST, bearer(media_token))).toBe(401);
    // A stale URL token does not spoil a good header.
    expect(await status("GET", `/api/files/download/${id}?access_token=stale`, bearer(access_token))).toBe(200);
  });

  test("end when the engine restarts, work with Unicode logins, and stay out of the logs", async () => {
    const password = "fake:пароль:🔑";
    await using engine = await Engine.start({ WEB_AUTH_ENABLED: "true", WEB_USERNAME: "用户", WEB_PASSWORD: password });
    const login = basic("用户", password);
    const reply = await send(engine, "POST", "/api/auth/session", { ...from(), ...login });
    expect(reply.status).toBe(200);
    const { access_token, media_token } = JSON.parse(reply.text) as { access_token: string; media_token: string };
    await send(engine, "GET", `/api/files/download/1?access_token=${media_token}`, from());
    await send(engine, "GET", LIST, { ...from(), ...bearer(access_token) });

    await engine.stop();
    await engine.start();
    expect(detail(await send(engine, "GET", LIST, { ...from(), ...bearer(access_token) }))).toEqual(LOGIN_REQUIRED);
    expect((await send(engine, "GET", LIST, { ...from(), ...login })).status).toBe(200);
    for (const secret of [password, login.Authorization.slice(6), access_token, media_token]) expect(engine.logs).not.toContain(secret);
  }, 60_000);
});

describe("write origins", () => {
  test("must be the engine itself or a configured dashboard", async () => {
    const { port } = new URL(secured.url);
    for (const origin of [secured.url, "https://dash.example", "https://abc.preview.example"]) {
      for (const engine of [secured, open]) {
        const own = origin === secured.url ? engine.url : origin;
        expect([own, (await mkdir(engine, { ...from(), ...GOOD, Origin: own })).status]).toEqual([own, 200]);
      }
    }
    for (const origin of [
      "https://evil.example", "null", secured.url.replace("http:", "https:"), `http://localhost:${port}`, "http://dash.example", "https://dash.example:444", "https://DASH.example",
      "https://nas.example", "https://abc.preview.example.evil.example", "https://evil.example/https://abc.preview.example", "https://a.b.preview.example",
    ]) {
      for (const engine of [secured, open]) expect([origin, ...detail(await mkdir(engine, { ...from(), ...GOOD, Origin: origin }))]).toEqual([origin, ...BAD_ORIGIN]);
    }
  });

  test("apply to every write, before the password is checked, but not to reads", async () => {
    const evil = { Origin: "https://evil.example" };
    for (const [method, path] of [["POST", "/api/auth/session"], ["DELETE", "/api/files/2"], ["PUT", "/api/files/uploads/a?offset=0"]] as const) {
      expect(detail(await send(secured, method, path, { ...from(), ...GOOD, ...evil }))).toEqual(BAD_ORIGIN);
    }
    expect(detail(await mkdir(secured, { ...from(), ...evil }))).toEqual(BAD_ORIGIN);
    expect((await send(secured, "GET", LIST, { ...from(), ...GOOD, ...evil })).status).toBe(200);
  });

  test("follow the host and scheme a trusted proxy reports", async () => {
    const proxied = { ...GOOD, Host: "nas.home", Origin: "https://nas.home" };
    expect((await mkdir(secured, { ...from(), ...proxied, "X-Forwarded-Proto": "https" })).status).toBe(200);
    expect(detail(await mkdir(secured, { ...from(), ...proxied }))).toEqual(BAD_ORIGIN);
    // Anyone can send X-Forwarded-Host, so it never makes an origin trusted.
    expect(detail(await mkdir(secured, { ...from(), ...GOOD, Origin: "https://nas.home", "X-Forwarded-Host": "nas.home", "X-Forwarded-Proto": "https" }))).toEqual(BAD_ORIGIN);
  });
});

describe("host names without a login", () => {
  // A hostile page can point its own domain at 127.0.0.1 (DNS rebinding); it can't do that with an IP address.
  test.each(["localhost", "LOCALHOST:1", "nas.localhost:80", "127.0.0.1", "192.168.1.5:80", "[::1]:80", "dash.example", "nas.example:8443", "abc.preview.example"])("trusts %s", async (Host) => {
    expect((await send(open, "GET", LIST, { ...from(), Host })).status).toBe(200);
  });

  // JavaScript's URL parser turns the numeric forms into 127.0.0.1; they are names here, and names need configuring.
  test.each(["evil.example", "localhost.evil.example", "127.0.0.1.evil.example", "evillocalhost", "nas.example", "dash.example:444", "[bad", "127.1", "2130706433", "0x7f.1"])("refuses %s", async (Host) => {
    expect(detail(await send(open, "GET", LIST, { ...from(), Host }))).toEqual(BAD_HOST);
    expect(detail(await mkdir(open, { ...from(), Host, Origin: `http://${Host}` }))).toEqual(BAD_HOST);
  });

  test("covers every X-Forwarded-Host and the health check", async () => {
    const through = (forwarded: string | string[]) => send(open, "GET", LIST, { ...from(), "X-Forwarded-Host": forwarded });
    expect((await through("localhost:3000")).status).toBe(200);
    for (const forwarded of ["evil.example", "localhost, evil.example", ["localhost", "evil.example"]]) expect(detail(await through(forwarded))).toEqual(BAD_HOST);
    expect(detail(await send(open, "GET", "/api/system/health", { Host: "evil.example" }))).toEqual(BAD_HOST);
  });

  test("do not matter once a login is required", async () => {
    expect((await send(secured, "GET", LIST, { ...from(), ...GOOD, Host: "evil.example", "X-Forwarded-Host": "evil.example" })).status).toBe(200);
  });
});

describe("login limit", () => {
  test("blocks passwords after ten failures, but not sessions or other clients", async () => {
    const { access_token } = await signIn(secured);
    const address = "203.0.113.1";
    await fail(secured, address, MAX_FAILURES - 1);
    expect((await send(secured, "GET", LIST, { ...from(address), ...GOOD })).status).toBe(200); // Success does not reset the count.
    await fail(secured, address, 1);

    const blocked = await send(secured, "GET", LIST, { ...from(address), ...GOOD });
    expect(detail(blocked)).toEqual(BLOCKED);
    expect(Number(blocked.headers["retry-after"])).toBeWithin(241, 301);
    expect(detail(await send(secured, "POST", "/api/auth/session", { ...from(address), ...GOOD }))).toEqual(BLOCKED);
    expect((await send(secured, "GET", LIST, { ...from(address), ...bearer(access_token) })).status).toBe(200);
    expect((await send(secured, "GET", LIST, { ...from("203.0.113.2"), ...GOOD })).status).toBe(200);
  });

  test("counts malformed passwords, but not missing logins, bad tokens or bad origins", async () => {
    const address = "203.0.113.3";
    for (let i = 0; i <= MAX_FAILURES; i++) {
      await send(secured, "GET", LIST, from(address));
      await send(secured, "GET", LIST, { ...from(address), ...bearer("stale") });
      await mkdir(secured, { ...from(address), ...WRONG, Origin: "https://evil.example" });
    }
    expect((await send(secured, "GET", LIST, { ...from(address), ...GOOD })).status).toBe(200);
    for (let i = 0; i < MAX_FAILURES; i++) await send(secured, "GET", LIST, { ...from(address), Authorization: "Basic !!!" });
    expect((await send(secured, "GET", LIST, { ...from(address), ...GOOD })).status).toBe(429);
  });

  test("treats an IPv6 /64, and both spellings of an IPv4 address, as one client", async () => {
    for (let i = 1; i <= MAX_FAILURES; i++) await fail(secured, `2001:db8:1:1::${i}`, 1);
    expect((await send(secured, "GET", LIST, { ...from("2001:db8:1:1:ffff::1"), ...GOOD })).status).toBe(429);
    expect((await send(secured, "GET", LIST, { ...from("2001:db8:1:2::1"), ...GOOD })).status).toBe(200);
    await fail(secured, "203.0.113.4");
    expect((await send(secured, "GET", LIST, { ...from("::ffff:203.0.113.4"), ...GOOD })).status).toBe(429);
  });

  test("is separate for WebDAV, in both its login schemes", async () => {
    const propfind = (address: string, headers: Headers = {}) => send(secured, "PROPFIND", "/webdav/", { ...from(address), Depth: "0", ...headers });
    const dav = basic("nasuser", DAV_PASSWORD);
    await fail(secured, "203.0.113.5");
    expect((await propfind("203.0.113.5", dav)).status).toBe(207);

    for (let i = 0; i <= MAX_FAILURES; i++) expect((await propfind("203.0.113.6")).status).toBe(401);
    expect((await propfind("203.0.113.6", dav)).status).toBe(207);
    for (let i = 0; i < MAX_FAILURES; i++) expect((await propfind("203.0.113.6", WRONG)).status).toBe(401);
    expect(detail(await propfind("203.0.113.6", dav))).toEqual(BLOCKED);
    expect((await send(secured, "GET", LIST, { ...from("203.0.113.6"), ...GOOD })).status).toBe(200);

    const md5 = (text: string) => createHash("md5").update(text).digest("hex");
    for (let i = 0; i < MAX_FAILURES; i++) {
      const [, realm, nonce] = /realm="([^"]*)".*nonce="([^"]*)"/.exec(String((await propfind("203.0.113.7")).headers["www-authenticate"]))!;
      const response = md5(`${md5(`nasuser:${realm}:wrong`)}:${nonce}:00000001:c:auth:${md5("PROPFIND:/webdav/")}`);
      const Authorization = `Digest username="nasuser", realm="${realm}", nonce="${nonce}", uri="/webdav/", qop=auth, nc=00000001, cnonce="c", response="${response}"`;
      expect((await propfind("203.0.113.7", { Authorization })).status).toBe(401);
    }
    expect((await propfind("203.0.113.7", dav)).status).toBe(429);
  });
});

describe("client addresses behind proxies", () => {
  const blockedFor = async (engine: Engine, forwarded: string | string[]) => (await send(engine, "GET", LIST, { "X-Forwarded-For": forwarded, ...GOOD })).status === 429;

  test("come from the nearest address that is not a trusted proxy", async () => {
    await fail(secured, "203.0.113.10");
    for (const same of ["9.9.9.9, 203.0.113.10", "203.0.113.10, 127.0.0.1", "203.0.113.10:4711", ["9.9.9.9", "203.0.113.10"]]) expect([same, await blockedFor(secured, same)]).toEqual([same, true]);
    expect(await blockedFor(secured, "203.0.113.10, 9.9.9.9")).toBe(false);
  });

  test("follow FORWARDED_ALLOW_IPS", async () => {
    const start = (allowed: string) => Engine.start({ WEB_AUTH_ENABLED: "true", FORWARDED_ALLOW_IPS: allowed });
    await using stack = new AsyncDisposableStack();
    const [chain, untrusted, all] = (await Promise.all([start("127.0.0.1,10.0.0.0/8"), start("10.0.0.0/8"), start("*")])).map((engine) => stack.use(engine));

    await fail(chain!, "203.0.113.1");
    expect(await blockedFor(chain!, "9.9.9.9, 203.0.113.1, 10.1.2.3")).toBe(true);
    expect(await blockedFor(chain!, "203.0.113.1, 11.1.2.3")).toBe(false);

    // The test connects from 127.0.0.1, which this engine does not trust to speak for anyone else.
    await fail(untrusted!, "203.0.113.1");
    expect(await blockedFor(untrusted!, "203.0.113.2")).toBe(true);
    const proxied = { Host: "nas.home", Origin: "https://nas.home", "X-Forwarded-Proto": "https" };
    expect(detail(await mkdir(untrusted!, proxied))).toEqual(BAD_ORIGIN);

    await fail(all!, "203.0.113.1");
    expect(await blockedFor(all!, "203.0.113.1, 9.9.9.9")).toBe(true);
  }, 60_000);
});

test("rejects an upload before its body arrives", async () => {
  await fail(secured, "203.0.113.20");
  const { host, port } = new URL(secured.url);
  const answer = (headers: Headers) => new Promise<string>((resolve, reject) => {
    const socket = connect(Number(port), "127.0.0.1", () => {
      const lines = Object.entries({ Host: host, "Content-Type": "multipart/form-data; boundary=b", "Content-Length": "1000000", ...headers }).map(([name, value]) => `${name}: ${String(value)}`);
      socket.write(`POST /api/files/upload HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`); // And no body.
    });
    socket.setTimeout(5000, () => socket.destroy(new Error("The engine waited for the body")));
    socket.once("data", (data) => (resolve(data.toString().split(" ")[1]!), socket.destroy()));
    socket.once("error", reject);
  });
  expect(await answer(from())).toBe("401");
  expect(await answer({ ...from(), ...GOOD, Origin: "https://evil.example" })).toBe("403");
  expect(await answer({ ...from("203.0.113.20"), ...GOOD })).toBe("429");
});

describe("CORS", () => {
  test("lets configured dashboards read answers, including errors", async () => {
    for (const Origin of ["https://dash.example", "https://abc.preview.example"]) {
      for (const [login, status] of [[GOOD, 200], [{}, 401]] as const) {
        const { headers, ...reply } = await send(secured, "GET", LIST, { ...from(), ...login, Origin });
        expect(reply.status).toBe(status);
        expect(headers).toMatchObject({ "access-control-allow-origin": Origin, "access-control-allow-credentials": "true", vary: expect.stringContaining("Origin") });
        expect(String(headers["access-control-expose-headers"]).split(/,\s*/).sort()).toEqual(["Accept-Ranges", "Content-Disposition", "Content-Length", "Content-Range"]);
      }
    }
    const evil = await send(secured, "GET", LIST, { ...from(), ...GOOD, Origin: "https://evil.example" });
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
  });

  test("answers preflights without a login, for configured dashboards only", async () => {
    const preflight = (Origin: string, method: string) => send(secured, "OPTIONS", "/api/files/mkdir", {
      ...from(), Origin, "Access-Control-Request-Method": method, "Access-Control-Request-Headers": "authorization,content-type,range",
    });
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      const { status, headers } = await preflight("https://dash.example", method);
      expect([status, headers["access-control-allow-origin"], headers["access-control-allow-credentials"]]).toEqual([200, "https://dash.example", "true"]);
      expect(String(headers["access-control-allow-methods"])).toContain(method);
      for (const name of ["authorization", "content-type", "range"]) expect(String(headers["access-control-allow-headers"]).toLowerCase()).toContain(name);
    }
    const evil = await preflight("https://evil.example", "POST");
    expect([evil.status, evil.headers["access-control-allow-origin"]]).toEqual([400, undefined]);
  });
});
