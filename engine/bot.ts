/** The Telegram bot for its one administrator: a few commands, and attachments go to /Inbox. */
import type { Services } from "./app";
import { messageOf } from "./errors";
import { log } from "./log";
import { Spool } from "./spool";
import { TelegramError } from "./telegram";
import { publicPath } from "./tree";
import { escapeXml } from "./xml";

const POLL_SECONDS = 50, PAGE_LENGTH = 3500;
const HELP = `<b>Telegram NAS</b>
/status — storage
/ls [path] — browse
/search term — search
Send a document/photo/video/audio to store it in /Inbox.
<b>Privacy:</b> the original attachment is already on Telegram in plaintext; NAS encrypts its stored copy.`;

interface Attachment {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  file_size?: number;
  mime_type?: string;
}
interface Message {
  message_id: number;
  chat: { id: number };
  from?: { id: number };
  text?: string;
  document?: Attachment;
  video?: Attachment;
  audio?: Attachment;
  photo?: Attachment[];
}

const escape = (text: string) => escapeXml(text).replaceAll("'", "&#x27;");
/** The first characters, without cutting one in half. */
const shorten = (text: string, length: number) => [...text].slice(0, length).join("");

/** `/command argument`, or null if it is not one, or meant for another bot. */
export function parseCommand(text: string | undefined, username: string | null): { command: string; argument: string } | null {
  const match = /^\/([^\s@]*)(?:@(\S*))?(?:\s+([\s\S]*))?$/.exec(text ?? "");
  if (!match || (match[2] && username && match[2].toLowerCase() !== username.toLowerCase())) return null;
  return { command: match[1]!, argument: match[3]?.trim() ?? "" };
}

export class Bot {
  private readonly stopping = new AbortController();
  private readonly tasks = new Set<Promise<void>>();
  private loop: Promise<void> = Promise.resolve();
  private username: string | null = null;

  constructor(private readonly services: Services) {}

  start(): void {
    this.loop = this.poll();
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.race([Promise.allSettled([this.loop, ...this.tasks]), Bun.sleep(3000)]);
  }

  private async poll(): Promise<void> {
    const { telegram } = this.services, { signal } = this.stopping;
    let offset: number | undefined, pause = 1;
    while (!signal.aborted) {
      let updates: { update_id: number; message?: Message }[];
      try {
        this.username ??= (await telegram.call("getMe", {}, signal)).username ?? "";
        updates = await telegram.call("getUpdates", { timeout: POLL_SECONDS, allowed_updates: ["message"], ...(offset === undefined ? {} : { offset }) }, signal);
        pause = 1;
      } catch (error) {
        if (signal.aborted) return;
        const isRejected = error instanceof TelegramError && error.kind === "auth", seconds = isRejected ? 60 : pause;
        // Error 409 means that another program, or a webhook, already reads this bot's messages.
        log.warn(`Bot polling failed (${messageOf(error)}); retrying in ${seconds}s`);
        pause = Math.min(pause * 2, 60);
        const waited = Promise.withResolvers<void>(), timer = setTimeout(waited.resolve, seconds * 1000);
        signal.addEventListener("abort", () => waited.resolve(), { once: true });
        await waited.promise;
        clearTimeout(timer);
        continue;
      }
      for (const { update_id, message } of updates) {
        offset = update_id + 1; // The next request confirms it.
        if (!message) continue;
        const task = this.handle(message).catch((error) => log.warn(`Bot update handling failed: ${messageOf(error)}`)).finally(() => this.tasks.delete(task));
        this.tasks.add(task);
      }
    }
  }

  private reply(message: Message, text: string): Promise<Message> {
    return this.services.telegram.call("sendMessage", { chat_id: message.chat.id, text, parse_mode: "HTML" });
  }

  private async replyLines(message: Message, lines: string[]): Promise<void> {
    let page = "";
    for (const line of lines) {
      if (page && page.length + line.length > PAGE_LENGTH) {
        await this.reply(message, page);
        page = "";
      }
      page += `${line}\n`;
    }
    if (page) await this.reply(message, page);
  }

  private async handle(message: Message): Promise<void> {
    const { tree, keys, settings } = this.services, { adminId } = settings.telegram;
    const isAdmin = Boolean(adminId) && String(message.from?.id) === String(adminId);
    const parsed = parseCommand(message.text, this.username);
    if (!isAdmin) {
      if (parsed && ["start", "help"].includes(parsed.command)) await this.reply(message, "Unauthorized. Configure TELEGRAM_ADMIN_USER_ID for this private bot.");
      return;
    }
    if (!parsed) return await this.store(message);
    const { command, argument } = parsed;
    if (command === "start" || command === "help") await this.reply(message, HELP);
    else if (command === "status") {
      const stats = tree.stats();
      await this.reply(message, `Files: ${stats.total_files}\nBytes: ${stats.total_bytes}\nChunks: ${stats.total_chunks}\nEncryption: ${keys.mode}\nPending remote cleanup: ${stats.pending_remote_cleanup}`);
    } else if (command === "ls") {
      const path = argument || "/";
      let lines: string[];
      try {
        lines = tree.list(tree.requireFolder(tree.byPath(publicPath(path)))).map((node) => `${node.is_directory ? "📁" : "📄"} ${escape(node.name)} (${node.size} bytes)`);
      } catch (error) {
        return void (await this.reply(message, escape(messageOf(error))));
      }
      await this.replyLines(message, [`<b>${escape(shorten(path, 512))}</b>`, ...lines]);
    } else if (command === "search") {
      if (!argument) return void (await this.reply(message, "Usage: /search term"));
      const nodes = tree.search(argument, false);
      await this.replyLines(message, nodes.length ? nodes.map((node) => `<code>${escape(shorten(node.path, 512))}</code>`) : ["No matches"]);
    }
  }

  private async store(message: Message): Promise<void> {
    const { telegram, uploads, settings, keys } = this.services, { attachmentMaxBytes: limit, hosted } = settings.telegram;
    const photo = message.photo?.at(-1), attachment = message.document ?? message.video ?? message.audio ?? photo;
    if (!attachment) return;
    if ((attachment.file_size ?? 0) > limit) {
      const reason = hosted ? "the hosted Bot API download limit (20 MB)" : `BOT_ATTACHMENT_MAX_MB (${Math.floor(limit / 1024 ** 2)} MB)`;
      return void (await this.reply(message, `Attachment exceeds ${reason}. Upload through the web dashboard instead.`));
    }
    const extension = attachment === photo ? "jpg" : message.video ? "mp4" : message.audio ? "mp3" : "bin";
    const name = attachment.file_name || `attachment_${attachment.file_unique_id}.${extension}`;
    const type = attachment.mime_type || (attachment === photo ? "image/jpeg" : "application/octet-stream");
    const status = await this.reply(message, "Receiving attachment…");
    const edit = (text: string) => telegram.call("editMessageText", { chat_id: status.chat.id, message_id: status.message_id, text, parse_mode: "HTML" });
    let result: string;
    try {
      await using spool = await Spool.from(telegram.attachment(attachment.file_id, limit, this.stopping.signal));
      const node = await uploads.upload(spool, "/Inbox", name, type);
      result = `Stored <code>${escape(node.path)}</code> (${node.size} bytes). Storage mode: ${keys.mode}.`;
    } catch (error) {
      log.warn(`Bot upload failed: ${messageOf(error)}`);
      result = `Upload failed: ${escape(shorten(error instanceof TelegramError ? error.description : messageOf(error), 2000))}`;
    }
    await edit(result);
  }
}
