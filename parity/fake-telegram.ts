/**
 * The part of the Telegram Bot API that an engine uses for storage, with faults on demand.
 *
 * Engine mock mode never makes a request, so it can't show what an engine does when Telegram
 * rate-limits, loses a reply or cuts a download. Point an engine here with `settings`.
 * `receive` plays a person who writes to the bot; `chat` is what the bot answered.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Settings } from "./harness";

export const DOWNLOAD_LIMIT = 20_000_000;
const UPLOAD_LIMIT = 50_000_000;
const TOKEN = "123456:parity-fake-token";
const CHANNEL = -1001;

export type Method = "getUpdates" | "getMe" | "getChat" | "getChatMember" | "sendDocument" | "getFile" | "deleteMessage" | "pinChatMessage" | "download";

export type Fault =
  /** 429 asking the caller to wait. */
  | { kind: "rateLimit"; seconds: number }
  /** An API error; nothing happens on the server. */
  | { kind: "refuse"; status: number; description: string }
  /** The request takes effect, but the connection closes before any reply. */
  | { kind: "dropReply" }
  /** Downloads only: the connection closes after this many bytes. */
  | { kind: "cut"; afterBytes: number }
  /** Downloads only: one bit is flipped at this offset of the stored file. */
  | { kind: "corrupt"; at: number }
  /** Downloads only: answers 200 with the whole file, as a server without range support does. */
  | { kind: "ignoreRange" };

export interface Document {
  messageId: number;
  fileId: string;
  path: string;
  bytes: Uint8Array;
  pinned: boolean;
}

export interface Call {
  method: string;
  params: Record<string, unknown>;
  /** The Range header of a download. */
  range?: string;
}

/** What the bot wrote. An edited message keeps its place. */
export interface Sent {
  id: number;
  text: string;
}

/** One request that the fake keeps waiting, so a test can act at an exact step. */
export interface Hold {
  /** Resolves once the request has arrived and waits. */
  reached: Promise<void>;
  release(): void;
}

class ApiError extends Error {
  constructor(readonly status: number, description: string, readonly parameters?: object) {
    super(description);
  }
}

export class FakeTelegram implements AsyncDisposable {
  /** Every request in order, including failed ones. */
  readonly calls: Call[] = [];
  /** What the channel holds now, by message ID. */
  readonly documents = new Map<number, Document>();
  /** The bot's messages, in order. */
  readonly chat: Sent[] = [];
  private readonly updates: { update_id: number; message: object }[] = [];
  /** Attachments that people sent to the bot. They are not in the storage channel. */
  private readonly attachments: Document[] = [];
  private readonly faults = new Map<Method, Fault[]>();
  private readonly holds: { method: Method; when: "before" | "after"; skip: number; wait: () => Promise<void> }[] = [];
  private nextId = 1;

  private constructor(private readonly server: Server) {}

  static async start(): Promise<FakeTelegram> {
    const server = createServer((request, response) => void fake.handle(request, response));
    const fake = new FakeTelegram(server);
    await new Promise<void>((ready, fail) => server.once("error", fail).listen(0, "127.0.0.1", ready));
    return fake;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Engine settings that replace mock mode with this server. */
  get settings(): Settings {
    return {
      TELEGRAM_MOCK_MODE: "false",
      TELEGRAM_API_BASE_URL: this.url,
      TELEGRAM_BOT_TOKEN: TOKEN,
      TELEGRAM_CHANNEL_ID: String(CHANNEL),
    };
  }

  /** Makes the next calls of a method fail, one fault per call, in order. */
  fail(method: Method, ...faults: Fault[]): void {
    this.faults.set(method, [...(this.faults.get(method) ?? []), ...faults]);
  }

  /** Keeps one call waiting: before it takes effect, or after, with only the reply missing. `skip` lets earlier calls pass. */
  hold(method: Method, when: "before" | "after", skip = 0): Hold {
    const arrival = Promise.withResolvers<void>(), exit = Promise.withResolvers<void>();
    this.holds.push({ method, when, skip, wait: () => (arrival.resolve(), exit.promise) });
    return { reached: arrival.promise, release: exit.resolve };
  }

  /** Faults that no call has used yet. A test that expects a fault should end with none. */
  get unusedFaults(): number {
    return [...this.faults.values()].reduce((count, queue) => count + queue.length, 0);
  }

  callsTo(method: Method): Call[] {
    return this.calls.filter((call) => call.method === method);
  }

  /** Someone writes to the bot. */
  receive(from: number, message: object): void {
    const id = this.nextId++;
    this.updates.push({ update_id: 1000 + id, message: { message_id: id, chat: { id: from, type: "private" }, from: { id: from, is_bot: false }, ...message } });
  }

  /** Registers an attachment for `receive`, and returns how a message refers to it. */
  attach(bytes: Uint8Array) {
    const id = this.nextId++, fileId = `ATTACHMENT-${id}`;
    this.attachments.push({ messageId: id, fileId, path: `documents/attachment_${id}`, bytes, pinned: false });
    return { file_id: fileId, file_unique_id: `unique${id}`, file_size: bytes.length };
  }

  /** Fills the channel with documents saved from an earlier run. New ones get higher message IDs. */
  load(documents: Iterable<Document>): void {
    for (const document of documents) {
      this.documents.set(document.messageId, { ...document });
      this.nextId = Math.max(this.nextId, document.messageId + 1);
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((closed) => this.server.close(closed));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const path = decodeURIComponent(new URL(request.url ?? "/", "http://fake").pathname);
      const body = await readBody(request);
      if (path.startsWith("/file/")) await this.download(path, request, response);
      else await this.call(path, body, request, response);
    } catch (error) {
      if (response.headersSent || request.destroyed && !request.complete) return void response.destroy();
      const known = error instanceof ApiError;
      const status = known ? error.status : 500;
      reply(response, status, {
        ok: false, error_code: status, description: known ? error.message : `Fake server bug: ${String(error)}`,
        ...(known && error.parameters ? { parameters: error.parameters } : {}),
      });
    }
  }

  private async call(path: string, body: Uint8Array<ArrayBuffer>, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const [, bot, method = ""] = path.split("/");
    const params = await readParams(body, request.headers["content-type"] ?? "");
    this.calls.push({ method, params });
    if (bot !== `bot${TOKEN}`) throw new ApiError(401, "Unauthorized");
    const held = this.nextHold(method as Method);
    if (held?.when === "before") await held.wait();
    const fault = this.nextFault(method as Method);
    if (method === "getUpdates") await this.nextUpdate(params, response);
    const result = this.run(method, params);
    if (held?.when === "after") await held.wait();
    if (fault?.kind === "dropReply") return void response.destroy();
    reply(response, 200, { ok: true, result });
  }

  /** Long polling: answers when there is something new, or when the time is up. */
  private async nextUpdate({ offset = 0, timeout = 0 }: Record<string, unknown>, response: ServerResponse): Promise<void> {
    const deadline = Date.now() + Number(timeout) * 1000;
    while (Date.now() < deadline && !response.destroyed && !this.updates.some((update) => update.update_id >= Number(offset))) await Bun.sleep(20);
  }

  private run(method: string, params: Record<string, unknown>): unknown {
    if (method === "getMe") return { id: 123456, is_bot: true, first_name: "Parity", username: "parity_fake_bot" };
    if (method === "getFile") {
      const document = this.find((item) => item.fileId === params.file_id);
      if (!document) throw new ApiError(400, "Bad Request: invalid file_id");
      if (document.bytes.length > DOWNLOAD_LIMIT) throw new ApiError(400, "Bad Request: file is too big");
      return { file_id: document.fileId, file_size: document.bytes.length, file_path: document.path };
    }
    if (method === "getUpdates") return this.updates.filter((update) => update.update_id >= Number(params.offset ?? 0));
    if (method === "sendMessage") {
      const sent = { id: this.nextId++, text: String(params.text) };
      this.chat.push(sent);
      return { message_id: sent.id, chat: { id: params.chat_id }, text: sent.text };
    }
    if (method === "editMessageText") {
      const sent = this.chat.find((message) => message.id === params.message_id);
      if (!sent) throw new ApiError(400, "Bad Request: message to edit not found");
      sent.text = String(params.text);
      return true;
    }
    if (!["getChat", "getChatMember", "sendDocument", "deleteMessage", "pinChatMessage"].includes(method)) throw new ApiError(404, "Not Found");

    if (String(params.chat_id) !== String(CHANNEL)) throw new ApiError(400, "Bad Request: chat not found");
    if (method === "getChat") return { id: CHANNEL, type: "channel", title: "Parity" };
    if (method === "getChatMember") return { status: "administrator", can_post_messages: true, can_delete_messages: true };
    if (method === "sendDocument") {
      const bytes = params.document;
      if (!(bytes instanceof Uint8Array) || !bytes.length) throw new ApiError(400, "Bad Request: file must be non-empty");
      if (bytes.length > UPLOAD_LIMIT) throw new ApiError(413, "Request Entity Too Large");
      const messageId = this.nextId++;
      // The ID and the path differ, as they do on Telegram, so an engine can't confuse them.
      const document = { messageId, fileId: `BQAC-${messageId}-${crypto.randomUUID()}`, path: `documents/file_${messageId}.bin`, bytes, pinned: false };
      this.documents.set(messageId, document);
      return { message_id: messageId, chat: { id: CHANNEL, type: "channel" }, document: { file_id: document.fileId, file_size: bytes.length } };
    }
    const document = this.documents.get(Number(params.message_id));
    if (!document) throw new ApiError(400, `Bad Request: message to ${method === "deleteMessage" ? "delete" : "pin"} not found`);
    if (method === "deleteMessage") this.documents.delete(document.messageId);
    else document.pinned = true;
    return true;
  }

  private async download(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const range = request.headers.range;
    this.calls.push({ method: "download", params: { path }, range });
    await this.nextHold("download")?.wait();
    const document = this.find((item) => path === `/file/bot${TOKEN}/${item.path}`);
    if (!document) throw new ApiError(404, "Not Found");
    const fault = this.nextFault("download");

    const match = fault?.kind === "ignoreRange" ? null : /^bytes=(\d+)-(\d*)$/.exec(range ?? "");
    const size = document.bytes.length;
    const start = match ? Number(match[1]) : 0;
    const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start > end) throw new ApiError(416, "Range Not Satisfiable");
    const bytes = document.bytes.slice(start, end + 1);
    if (fault?.kind === "corrupt") {
      if (fault.at < start || fault.at > end) throw new Error(`corrupt offset ${fault.at} is outside ${start}-${end}`);
      bytes[fault.at - start]! ^= 1;
    }
    response.writeHead(match ? 206 : 200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": bytes.length,
      ...(match ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    });
    if (fault?.kind === "dropReply") return void response.destroy();
    if (fault?.kind !== "cut") return void response.end(bytes);
    if (fault.afterBytes >= bytes.length) throw new Error(`cut after ${fault.afterBytes} would not shorten ${bytes.length} bytes`);
    // end(), not destroy(): a reset could also discard bytes the client has not read yet.
    response.write(bytes.subarray(0, fault.afterBytes), () => response.socket?.end());
  }

  /** Takes the next fault and applies the kinds that never reach the operation itself. */
  private nextFault(method: Method): Fault | undefined {
    const fault = this.faults.get(method)?.shift();
    if (!fault) return undefined;
    if (fault.kind === "rateLimit") throw new ApiError(429, `Too Many Requests: retry after ${fault.seconds}`, { retry_after: fault.seconds });
    if (fault.kind === "refuse") throw new ApiError(fault.status, fault.description);
    if (fault.kind !== "dropReply" && method !== "download") throw new Error(`${fault.kind} only applies to downloads`);
    return fault;
  }

  private nextHold(method: Method) {
    const index = this.holds.findIndex((hold) => hold.method === method && hold.skip-- === 0);
    return index < 0 ? undefined : this.holds.splice(index, 1)[0];
  }

  private find(match: (document: Document) => boolean): Document | undefined {
    return [...this.documents.values(), ...this.attachments].find(match);
  }
}

async function readBody(request: IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array[] = [];
  for await (const part of request) parts.push(part as Uint8Array);
  return new Uint8Array(Buffer.concat(parts));
}

async function readParams(body: Uint8Array<ArrayBuffer>, type: string): Promise<Record<string, unknown>> {
  if (!body.length) return {};
  if (type.startsWith("application/json")) return JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
  if (!type.startsWith("multipart/form-data")) throw new ApiError(400, `Bad Request: unsupported content type ${type}`);
  const params: Record<string, unknown> = {};
  for (const [name, value] of await new Response(body, { headers: { "Content-Type": type } }).formData()) {
    params[name] = typeof value === "string" ? value : new Uint8Array(await (value as Blob).arrayBuffer());
  }
  return params;
}

function reply(response: ServerResponse, status: number, body: object): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) }).end(text);
}
