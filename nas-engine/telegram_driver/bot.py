import html
import logging
import tempfile
from aiogram import Bot, Dispatcher, Router, types, F
from aiogram.filters import Command, CommandStart
from aiogram.enums import ParseMode
from aiogram.client.default import DefaultBotProperties
from config import settings
from database.session import async_session_factory
from core.crypto import get_crypto_engine
from core.cache import ChunkCacheManager
from core.vfs import VirtualFileSystem
from core.uploads import UploadService, AsyncReader
from telegram_driver.client import TelegramStorageClient

logger = logging.getLogger(__name__)
router = Router()
crypto = get_crypto_engine()
vfs = VirtualFileSystem(crypto)


def is_authorized(user_id):
    return bool(settings.TELEGRAM_ADMIN_USER_ID) and str(user_id) == str(settings.TELEGRAM_ADMIN_USER_ID)


def authorized(message):
    return message.from_user is not None and is_authorized(message.from_user.id)


@router.message(CommandStart())
@router.message(Command("help"))
async def cmd_start(message):
    if not authorized(message):
        await message.answer("Unauthorized. Configure TELEGRAM_ADMIN_USER_ID for this private bot.")
        return
    await message.answer("<b>Telegram NAS</b>\n/status — storage\n/ls [path] — browse\n/search term — search\nSend a document/photo/video/audio to store it in /Inbox.\n<b>Privacy:</b> the original attachment is already on Telegram in plaintext; NAS encrypts its stored copy.")


@router.message(Command("status"))
async def cmd_status(message):
    if not authorized(message):
        return
    async with async_session_factory() as session:
        stats = await vfs.get_storage_stats(session)
    await message.answer(f"Files: {stats['total_files']}\nBytes: {stats['total_bytes']}\nChunks: {stats['total_chunks']}\nEncryption: {crypto.mode}\nPending remote cleanup: {stats['pending_remote_cleanup']}")


async def send_lines(message, lines):
    page = ""
    for line in lines:
        # Avoid splitting HTML entities/tags. Extremely long paths are truncated before escaping.
        if len(page) + len(line) > 3500:
            await message.answer(page, parse_mode=ParseMode.HTML)
            page = ""
        page += line + "\n"
    if page:
        await message.answer(page, parse_mode=ParseMode.HTML)


@router.message(Command("ls"))
async def cmd_ls(message):
    if not authorized(message):
        return
    parts = message.text.split(maxsplit=1)
    path = parts[1] if len(parts) > 1 else "/"
    try:
        async with async_session_factory() as session:
            nodes = await vfs.list_directory(session, path=path)
        await send_lines(message, [f"<b>{html.escape(path[:512])}</b>"] + [f"{'📁' if n.is_directory else '📄'} {html.escape(n.name)} ({n.size} bytes)" for n in nodes] or ["Empty directory"])
    except ValueError as exc:
        await message.answer(html.escape(str(exc)))


@router.message(Command("search"))
async def cmd_search(message):
    if not authorized(message):
        return
    parts = message.text.split(maxsplit=1)
    if len(parts) < 2:
        await message.answer("Usage: /search term")
        return
    async with async_session_factory() as session:
        nodes = await vfs.search_nodes(session, parts[1])
    await send_lines(message, [f"<code>{html.escape(n.path[:512])}</code>" for n in nodes] or ["No matches"])


@router.message(F.document | F.photo | F.video | F.audio)
async def handle_direct_file_upload(message: types.Message, bot: Bot):
    if not authorized(message):
        return
    attachment = message.document or message.video or message.audio or (message.photo[-1] if message.photo else None)
    if not attachment:
        return
    if attachment.file_size and attachment.file_size > 19 * 1024 * 1024:
        await message.answer("Attachment exceeds the hosted Bot API download limit. Upload through the web dashboard instead.")
        return
    filename = getattr(attachment, "file_name", None)
    if not filename:
        extension = "jpg" if message.photo else "mp4" if message.video else "mp3" if message.audio else "bin"
        filename = f"attachment_{attachment.file_unique_id}.{extension}"
    mime = getattr(attachment, "mime_type", None) or ("image/jpeg" if message.photo else "application/octet-stream")
    status = await message.answer("Receiving attachment…")
    client = TelegramStorageClient()
    try:
        with tempfile.SpooledTemporaryFile(max_size=10*1024*1024, mode="w+b") as spool:
            await bot.download(attachment, destination=spool)
            spool.seek(0)
            service = UploadService(crypto, client, ChunkCacheManager(), async_session_factory)
            node = await service.upload(AsyncReader(spool), "/Inbox", filename, mime)
        await status.edit_text(f"Stored <code>{html.escape(node.path)}</code> ({node.size} bytes). Storage mode: {crypto.mode}.")
    except Exception as exc:
        logger.warning("Bot upload failed: %s", type(exc).__name__)
        await status.edit_text(f"Upload failed: {html.escape(str(exc))[:2000]}")
    finally:
        await client.close()


def create_bot_dispatcher():
    dp = Dispatcher()
    if settings.TELEGRAM_MOCK_MODE or not settings.TELEGRAM_ADMIN_USER_ID or not settings.TELEGRAM_BOT_TOKEN or settings.TELEGRAM_BOT_TOKEN == "placeholder_token":
        return None, dp
    bot = Bot(token=settings.TELEGRAM_BOT_TOKEN, default=DefaultBotProperties(parse_mode=ParseMode.HTML))
    commands = Router()
    commands.message.register(cmd_start, CommandStart())
    commands.message.register(cmd_start, Command("help"))
    commands.message.register(cmd_status, Command("status"))
    commands.message.register(cmd_ls, Command("ls"))
    commands.message.register(cmd_search, Command("search"))
    commands.message.register(handle_direct_file_upload, F.document | F.photo | F.video | F.audio)
    dp.include_router(commands)
    return bot, dp
