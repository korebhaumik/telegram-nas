/** The Telegram Bot API, as far as storage needs it, and a stand-in on disk for mock mode. */
import { mkdirSync, realpathSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join, resolve, sep } from "node:path";
import type { Bytes } from "./crypto";
import { VaultError } from "./errors";
import { log } from "./log";
import { expandHome, type Settings } from "./settings";

const ATTEMPTS = 5;
const PIECE_BYTES = 256 * 1024;
const IDLE_MS = 120_000;

/** Never carries the address of a request: that contains the bot token. */
export class TelegramError extends Error {
  constructor(readonly endpoint: string, readonly code: number | null, readonly description: string, readonly kind: "other" | "auth" | "permission" | "rateLimit" = "other") {
    super(`Telegram API error (${endpoint}) [HTTP ${code ?? "Unknown"}]: ${description}`);
  }

  /** How a route answers when Telegram fails. */
  get answer(): VaultError {
    return this.kind === "rateLimit" ? new VaultError("Telegram rate limit exceeded; retry later", 429) : new VaultError(`Telegram storage error (${this.endpoint}): ${this.description}`, 502);
  }
}

/** A body that can be produced again, because a rate-limited upload has to be resent. */
export interface Upload {
  size: number;
  read: () => AsyncIterable<Bytes>;
}

interface Answer {
  status: number;
  body: any;
}

const failures = { unreachable: "Network error: Telegram could not be reached", uncertain: "Upload delivery uncertain after a network interruption; original file was not replaced" };
const backoff = (attempt: number) => Bun.sleep(1000 * 2 ** attempt);

export class Telegram {
  private readonly mockDir: string;

  constructor(private readonly settings: Settings) {
    this.mockDir = join(settings.cacheDir, "mock_telegram");
    if (this.mock) mkdirSync(this.mockDir, { recursive: true });
    else if (!settings.telegram.configured) log.warn("Telegram is not configured; mock storage is NOT enabled implicitly");
  }

  private get mock(): boolean {
    return this.settings.telegram.mock;
  }

  private address(path: string): string {
    return `${this.settings.telegram.apiUrl}${path}`;
  }

  // --- Storage -----------------------------------------------------------

  /** Stores one sealed blob. Once Telegram may have accepted it, it is never sent again. */
  async send(upload: Upload, name: string, caption: string): Promise<{ fileId: string; messageId: number }> {
    if (this.mock) {
      const fileId = `mock_${crypto.randomUUID().replaceAll("-", "")}`;
      await using file = await open(join(this.mockDir, `${fileId}.bin`), "wx");
      for await (const piece of upload.read()) await file.writeFile(piece);
      return { fileId, messageId: 1001 };
    }
    const result = await this.request("sendDocument", () => this.post(upload, name, caption));
    return { fileId: result.document.file_id, messageId: result.message_id };
  }

  /** Bytes start..end of a blob. Throws a TelegramError if fewer arrive, so the caller can resume. */
  async *stream(fileId: string, start: number, end: number, signal?: AbortSignal): AsyncGenerator<Bytes> {
    const length = end - start + 1;
    const path = this.mock ? join(this.mockDir, `${fileId}.bin`) : (await this.call("getFile", { file_id: fileId })).file_path as string;
    if (this.mock || path.startsWith("/")) return yield* this.local(this.mock ? path : this.localPath(path), start, length);

    const control = new AbortController();
    const stop = () => control.abort();
    signal?.addEventListener("abort", stop);
    let timer = setTimeout(stop, IDLE_MS);
    let remaining = length;
    try {
      signal?.throwIfAborted();
      const response = await fetch(this.address(`/file/bot${this.settings.telegram.token}/${path}`), {
        headers: { Range: `bytes=${start}-${end}`, "Accept-Encoding": "identity" }, signal: control.signal,
      });
      if (!response.ok || !response.body) throw new Error();
      let skip = response.status === 200 ? start : 0; // This server ignored the range.
      for await (let piece of response.body) {
        clearTimeout(timer);
        timer = setTimeout(stop, IDLE_MS);
        const dropped = Math.min(skip, piece.length);
        skip -= dropped;
        piece = piece.subarray(dropped, dropped + remaining);
        remaining -= piece.length;
        if (piece.length) yield piece;
        if (!remaining) return;
      }
      throw new Error();
    } catch {
      throw new TelegramError("download", null, "Chunk download failed");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      control.abort();
    }
  }

  /** A whole blob, for format-1 chunks, which can only be verified as a whole. */
  async download(fileId: string, size: number, signal?: AbortSignal): Promise<Bytes> {
    for (let attempt = 0; ; attempt++) {
      const data = Buffer.allocUnsafe(size);
      let at = 0;
      try {
        for await (const piece of this.stream(fileId, 0, size - 1, signal)) at += Buffer.from(piece.buffer, piece.byteOffset, piece.length).copy(data, at);
        return data;
      } catch (error) {
        if (!(error instanceof TelegramError) || error.endpoint !== "download" || signal?.aborted || attempt === ATTEMPTS - 1) throw error;
        await backoff(attempt);
      }
    }
  }

  /** A file that somebody sent to the bot. Goes on where it was if the connection drops. */
  async *attachment(fileId: string, limit: number, signal?: AbortSignal): AsyncGenerator<Bytes> {
    const { file_size: size } = await this.call("getFile", { file_id: fileId }, signal);
    if (!Number.isSafeInteger(size)) throw new TelegramError("getFile", null, "Telegram did not report the size of the attachment");
    if (size > limit) throw new TelegramError("getFile", null, "Attachment exceeds the download limit");
    for (let at = 0, attempt = 0; at < size; ) {
      try {
        for await (const piece of this.stream(fileId, at, size - 1, signal)) {
          at += piece.length;
          yield piece;
        }
      } catch (error) {
        if (!(error instanceof TelegramError) || signal?.aborted || ++attempt === ATTEMPTS) throw error;
        await backoff(attempt);
      }
    }
  }

  /** Removes a blob for good. False if Telegram refuses, as it may for old messages. */
  async delete(fileId: string, messageId: number | null): Promise<boolean> {
    if (this.mock) return rm(join(this.mockDir, `${fileId}.bin`), { force: true }).then(() => true);
    if (!messageId) return false;
    try {
      await this.call("deleteMessage", { chat_id: this.settings.telegram.channelId, message_id: messageId });
      return true;
    } catch (error) {
      log.warn(`Could not delete message ${messageId} from Telegram: ${error}`);
      return false;
    }
  }

  async pin(messageId: number): Promise<void> {
    if (!this.mock) await this.call("pinChatMessage", { chat_id: this.settings.telegram.channelId, message_id: messageId, disable_notification: true });
  }

  /** Checks the token, and that the bot may store files in the channel. */
  async verify(): Promise<void> {
    if (this.mock) return;
    const { channelId } = this.settings.telegram;
    const bot = await this.call("getMe");
    const chat = await this.call("getChat", { chat_id: channelId });
    const refuse = (endpoint: string, description: string): never => {
      throw new TelegramError(endpoint, 403, description, "permission");
    };
    if (chat.type === "private") return;
    if (!["channel", "group", "supergroup"].includes(chat.type)) refuse("getChat", "Unsupported or missing storage chat type");
    const member = await this.call("getChatMember", { chat_id: channelId, user_id: bot.id });
    const administrator = ["administrator", "creator"].includes(member.status);
    if (chat.type === "channel") {
      if (!administrator || member.can_post_messages === false) refuse("getChatMember", "Storage channel requires a bot administrator with posting permission");
    } else if (member.status === "member") {
      const permissions = chat.permissions ?? {};
      if ((permissions.can_send_documents ?? permissions.can_send_media_messages) === false) refuse("getChat", "Storage group does not permit the bot to send documents");
    } else if (!administrator && !(member.status === "restricted" && member.is_member && member.can_send_documents)) {
      refuse("getChatMember", "Bot is not an active group member permitted to send documents");
    }
  }

  /** Any Bot API method with JSON parameters. Returns its result. */
  call(endpoint: string, params: object = {}, signal?: AbortSignal): Promise<any> {
    return this.request(endpoint, async () => {
      const limit = AbortSignal.timeout(IDLE_MS);
      const response = await fetch(this.address(`/bot${this.settings.telegram.token}/${endpoint}`), {
        method: "POST", body: JSON.stringify(params), headers: { "Content-Type": "application/json" }, signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    }, signal);
  }

  // --- Requests ----------------------------------------------------------

  private async request(endpoint: string, attemptOnce: () => Promise<Answer>, signal?: AbortSignal): Promise<any> {
    const sending = endpoint === "sendDocument";
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      let answer: Answer;
      try {
        answer = await attemptOnce();
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof SourceError) throw error.cause;
        if (sending && !(error instanceof ConnectError)) throw new TelegramError(endpoint, null, failures.uncertain);
        if (attempt === ATTEMPTS - 1) throw new TelegramError(endpoint, null, failures.unreachable);
        await backoff(attempt);
        continue;
      }
      const { status, body } = answer;
      if (status === 429) {
        const seconds = Number(body?.parameters?.retry_after ?? 2);
        log.warn(`Telegram rate limit on ${endpoint}. Retrying in ${seconds}s (attempt ${attempt + 1}/${ATTEMPTS})`);
        await Bun.sleep(seconds * 1000);
        continue;
      }
      if (status >= 500 && !sending && attempt < ATTEMPTS - 1) {
        await backoff(attempt);
        continue;
      }
      if (body?.ok) return body.result;
      const description = String(body?.description ?? "Unknown Telegram error"), code = Number(body?.error_code ?? status);
      if (status === 401 || code === 401 || /unauthorized/i.test(description)) throw new TelegramError(endpoint, code, description, "auth");
      const permission = status === 400 || status === 403 || /chat not found|bot is not a member|not enough rights|bot was blocked|cannot send messages/i.test(description);
      throw new TelegramError(endpoint, code, description, permission ? "permission" : "other");
    }
    throw new TelegramError(endpoint, 429, "Max retries exceeded due to Telegram rate limiting", "rateLimit");
  }

  /**
   * One multipart upload, sent as it is read. It has its own connection: on a reused one that Telegram has just
   * closed, nobody could tell whether the blob arrived.
   */
  private post(upload: Upload, name: string, caption: string): Promise<Answer> {
    const boundary = `nas${crypto.randomUUID().replaceAll("-", "")}`;
    const field = (key: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`;
    const head = Buffer.from(`${field("chat_id", this.settings.telegram.channelId)}${field("caption", caption)}--${boundary}\r\n`
      + `Content-Disposition: form-data; name="document"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const url = new URL(this.address(`/bot${this.settings.telegram.token}/sendDocument`));
    const { promise, resolve, reject } = Promise.withResolvers<Answer>();
    let connected = false, done = false, wake = () => {};
    const outgoing = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "POST", agent: false, headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": head.length + upload.size + tail.length },
    });
    const finish = (settle: () => void) => {
      done = true;
      settle();
      wake();
    };
    outgoing.setTimeout(IDLE_MS, () => outgoing.destroy(new Error("timeout")));
    outgoing.on("error", (error: NodeJS.ErrnoException) => {
      const neverSent = !connected && ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ConnectionRefused", "FailedToOpenSocket"].includes(error.code ?? "");
      finish(() => reject(neverSent ? new ConnectError() : error));
    });
    outgoing.on("drain", () => wake());
    outgoing.on("response", (incoming) => {
      connected = true;
      let text = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (part: string) => (text += part));
      incoming.on("error", (error) => finish(() => reject(error)));
      incoming.on("end", () => {
        let body: unknown = {};
        try {
          body = JSON.parse(text);
        } catch {
          // Not an API answer; the status decides.
        }
        finish(() => resolve({ status: incoming.statusCode!, body }));
        outgoing.destroy(); // After an early refusal, the rest of the blob is not needed.
      });
    });
    const write = async (data: Bytes) => {
      // Racing against the reply instead would tie every piece to it, and keep the whole chunk in memory.
      if (!done && !outgoing.write(data)) await new Promise<void>((resume) => (wake = resume));
    };
    const writer = (async () => {
      try {
        await write(head);
        for await (const piece of upload.read()) {
          if (done) return;
          await write(piece);
        }
        if (!done) outgoing.end(tail);
      } catch (error) {
        finish(() => reject(new SourceError(error)));
        outgoing.destroy();
      }
    })();
    // A resend starts over with the same source, so this attempt has to be done with it first.
    return promise.finally(() => writer);
  }

  // --- A self-hosted Bot API server in --local mode stores files on disk ---

  private localPath(path: string): string {
    const root = this.settings.telegram.localFilesDir;
    if (!root) throw new TelegramError("getFile", null, "Bot API returned a local file path; set TELEGRAM_LOCAL_FILES_DIR");
    try {
      const real = realpathSync(path);
      if (real.startsWith(realpathSync(resolve(expandHome(root))) + sep)) return real;
    } catch {
      throw new TelegramError("getFile", null, "Local Bot API file could not be read");
    }
    throw new TelegramError("getFile", null, "Bot API file path is outside TELEGRAM_LOCAL_FILES_DIR");
  }

  private async *local(path: string, start: number, length: number): AsyncGenerator<Bytes> {
    const file = await open(path, "r").catch(() => {
      throw new VaultError("A stored chunk is missing from local storage", 502);
    });
    try {
      for (let at = 0; at < length; ) {
        const buffer = Buffer.allocUnsafe(Math.min(PIECE_BYTES, length - at));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, start + at);
        if (!bytesRead) throw new VaultError("File chunk integrity verification failed", 422);
        at += bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    } finally {
      await file.close();
    }
  }
}

/** The blob could not be read here. Nothing is wrong with Telegram. */
class SourceError extends Error {
  constructor(override readonly cause: unknown) {
    super("The upload source failed");
  }
}

/** No connection was made, so Telegram can't have received anything. */
class ConnectError extends Error {}
