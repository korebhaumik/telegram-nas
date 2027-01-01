/** The Telegram Bot API, as far as storage needs it, and a stand-in on disk for mock mode. */
import { VaultError } from "./errors";
import { log } from "./log";
import type { Settings } from "./settings";

const ATTEMPTS = 5;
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

interface Answer {
  status: number;
  body: any;
}

const UNREACHABLE = "Network error: Telegram could not be reached";
const backoff = (attempt: number) => Bun.sleep(1000 * 2 ** attempt);

export class Telegram {
  constructor(private readonly settings: Settings) {
    if (!this.mock && !settings.telegram.configured) log.warn("Telegram is not configured; mock storage is NOT enabled implicitly");
  }

  private get mock(): boolean {
    return this.settings.telegram.mock;
  }

  private address(path: string): string {
    return `${this.settings.telegram.apiUrl}${path}`;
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
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      let answer: Answer;
      try {
        answer = await attemptOnce();
      } catch {
        signal?.throwIfAborted();
        if (attempt === ATTEMPTS - 1) throw new TelegramError(endpoint, null, UNREACHABLE);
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
      if (status >= 500 && attempt < ATTEMPTS - 1) {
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
}
