"""Single-admin Telegram bot on the engine's own Bot API client (no framework).

Long-polls getUpdates, answers a few commands, and stores attachments in
/Inbox. Only messages from TELEGRAM_ADMIN_USER_ID do any work.
"""
import asyncio
import html
import logging
import tempfile
from config import settings
from database.session import async_session_factory
from core.crypto import get_crypto_engine
from core.cache import ChunkCacheManager
from core.vfs import VirtualFileSystem
from core.uploads import UploadService, AsyncReader
from telegram_driver.client import TelegramStorageClient, TelegramAPIError, TelegramAuthError

logger = logging.getLogger(__name__)
crypto = get_crypto_engine()
vfs = VirtualFileSystem(crypto)

POLL_TIMEOUT_S = 50
HELP = ("<b>Telegram NAS</b>\n/status — storage\n/ls [path] — browse\n/search term — search\n"
        "Send a document/photo/video/audio to store it in /Inbox.\n"
        "<b>Privacy:</b> the original attachment is already on Telegram in plaintext; NAS encrypts its stored copy.")


def is_authorized(user_id):
    return bool(settings.TELEGRAM_ADMIN_USER_ID) and str(user_id) == str(settings.TELEGRAM_ADMIN_USER_ID)


def parse_command(text, bot_username):
    """Returns (command, argument) for '/cmd[@bot] arg', or None if not addressed to this bot."""
    if not text or not text.startswith("/"):
        return None
    head, _, argument = text.partition(" ")
    command, _, mention = head[1:].partition("@")
    if mention and bot_username and mention.lower() != bot_username.lower():
        return None
    return command, argument.strip()


class NasBot:
    def __init__(self, client=None):
        self.api = client or TelegramStorageClient()
        self.username = None
        self.offset = None
        self._tasks = set()

    # --- Bot API helpers -------------------------------------------------
    async def reply(self, message, text, html_mode=True):
        params = {"chat_id": message["chat"]["id"], "text": text}
        if html_mode:
            params["parse_mode"] = "HTML"
        return await self.api.call("sendMessage", **params)

    async def edit(self, sent, text):
        await self.api.call("editMessageText", chat_id=sent["chat"]["id"], message_id=sent["message_id"],
                            text=text, parse_mode="HTML")

    async def send_lines(self, message, lines):
        page = ""
        for line in lines:
            # Avoid splitting HTML entities/tags. Extremely long paths are truncated before escaping.
            if len(page) + len(line) > 3500:
                await self.reply(message, page)
                page = ""
            page += line + "\n"
        if page:
            await self.reply(message, page)

    # --- Polling ----------------------------------------------------------
    async def run(self):
        backoff = 1
        while True:
            try:
                if self.username is None:
                    self.username = (await self.api.call("getMe")).get("username")
                params = {"timeout": POLL_TIMEOUT_S, "allowed_updates": ["message"]}
                if self.offset is not None:
                    params["offset"] = self.offset
                updates = await self.api.call("getUpdates", **params)
                backoff = 1
            except asyncio.CancelledError:
                raise
            except TelegramAuthError:
                logger.error("Bot polling paused: token rejected")
                await asyncio.sleep(60)
                continue
            except Exception as exc:
                # 409 means another poller or a webhook owns this bot.
                logger.warning("Bot polling failed (%s); retrying in %ss", type(exc).__name__, backoff)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 60)
                continue
            for update in updates:
                # Confirmed on the next getUpdates call, as Telegram requires.
                self.offset = update["update_id"] + 1
                message = update.get("message")
                if message:
                    task = asyncio.create_task(self.handle(message))
                    self._tasks.add(task)
                    task.add_done_callback(self._tasks.discard)

    async def stop(self):
        for task in list(self._tasks):
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        await self.api.close()

    # --- Handlers ---------------------------------------------------------
    async def handle(self, message):
        try:
            sender = message.get("from")
            authorized = sender is not None and is_authorized(sender.get("id"))
            parsed = parse_command(message.get("text"), self.username)
            if parsed:
                command, argument = parsed
                if command in ("start", "help"):
                    if not authorized:
                        await self.reply(message, "Unauthorized. Configure TELEGRAM_ADMIN_USER_ID for this private bot.", html_mode=False)
                    else:
                        await self.reply(message, HELP)
                elif authorized and command == "status":
                    await self.cmd_status(message)
                elif authorized and command == "ls":
                    await self.cmd_ls(message, argument or "/")
                elif authorized and command == "search":
                    await self.cmd_search(message, argument)
            elif authorized and any(k in message for k in ("document", "photo", "video", "audio")):
                await self.store_attachment(message)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("Bot update handling failed: %s", type(exc).__name__)

    async def cmd_status(self, message):
        async with async_session_factory() as session:
            stats = await vfs.get_storage_stats(session)
        await self.reply(message, f"Files: {stats['total_files']}\nBytes: {stats['total_bytes']}\nChunks: {stats['total_chunks']}\n"
                                  f"Encryption: {crypto.mode}\nPending remote cleanup: {stats['pending_remote_cleanup']}")

    async def cmd_ls(self, message, path):
        try:
            async with async_session_factory() as session:
                nodes = await vfs.list_directory(session, path=path)
            await self.send_lines(message, [f"<b>{html.escape(path[:512])}</b>"] + [
                f"{'📁' if n.is_directory else '📄'} {html.escape(n.name)} ({n.size} bytes)" for n in nodes])
        except ValueError as exc:
            await self.reply(message, html.escape(str(exc)))

    async def cmd_search(self, message, term):
        if not term:
            await self.reply(message, "Usage: /search term")
            return
        async with async_session_factory() as session:
            nodes = await vfs.search_nodes(session, term)
        await self.send_lines(message, [f"<code>{html.escape(n.path[:512])}</code>" for n in nodes] or ["No matches"])

    async def store_attachment(self, message):
        photo = message.get("photo")
        attachment = message.get("document") or message.get("video") or message.get("audio") or (photo[-1] if photo else None)
        if not attachment:
            return
        limit = settings.bot_attachment_max_bytes
        if (attachment.get("file_size") or 0) > limit:
            reason = ("the hosted Bot API download limit (20 MB)" if settings.uses_hosted_bot_api
                      else f"BOT_ATTACHMENT_MAX_MB ({limit // (1024 * 1024)} MB)")
            await self.reply(message, f"Attachment exceeds {reason}. Upload through the web dashboard instead.")
            return
        filename = attachment.get("file_name")
        if not filename:
            extension = "jpg" if photo else "mp4" if "video" in message else "mp3" if "audio" in message else "bin"
            filename = f"attachment_{attachment['file_unique_id']}.{extension}"
        mime = attachment.get("mime_type") or ("image/jpeg" if photo else "application/octet-stream")
        status = await self.reply(message, "Receiving attachment…")
        try:
            with tempfile.SpooledTemporaryFile(max_size=10*1024*1024, mode="w+b") as spool:
                await self.api.download_file_to(attachment["file_id"], spool, limit)
                spool.seek(0)
                service = UploadService(crypto, self.api, ChunkCacheManager(), async_session_factory)
                node = await service.upload(AsyncReader(spool), "/Inbox", filename, mime)
            await self.edit(status, f"Stored <code>{html.escape(node.path)}</code> ({node.size} bytes). Storage mode: {crypto.mode}.")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("Bot upload failed: %s", type(exc).__name__)
            detail = exc.description if isinstance(exc, TelegramAPIError) else str(exc)
            await self.edit(status, f"Upload failed: {html.escape(detail)[:2000]}")
