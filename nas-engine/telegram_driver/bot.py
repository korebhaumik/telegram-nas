import io
import logging
from typing import Optional, Tuple
from aiogram import Bot, Dispatcher, Router, types, F
from aiogram.filters import Command, CommandStart
from aiogram.enums import ParseMode
from aiogram.client.default import DefaultBotProperties

from config import settings
from database.session import async_session_factory
from core.crypto import CryptoEngine
from core.chunker import FileChunker
from core.vfs import VirtualFileSystem
from telegram_driver.client import (
    TelegramStorageClient,
    TelegramAPIError,
    TelegramAuthError,
    TelegramPermissionError,
)

logger = logging.getLogger(__name__)

router = Router()


def is_authorized(user_id: int) -> bool:
    if not settings.TELEGRAM_ADMIN_USER_ID:
        return True  # If not configured, allow access
    return str(user_id) == str(settings.TELEGRAM_ADMIN_USER_ID)


@router.message(CommandStart())
async def cmd_start(message: types.Message):
    if not is_authorized(message.from_user.id):
        await message.answer("⛔ Unauthorized. This is a private Telegram-NAS bot.")
        return

    welcome_text = (
        "<b>🛡️ Welcome to Telegram-NAS</b>\n\n"
        "Your private, end-to-end encrypted cloud storage system.\n\n"
        "<b>Available Commands:</b>\n"
        "• /status - View storage usage and system health\n"
        "• /ls [path] - Browse directory files\n"
        "• /search [term] - Search for files\n"
        "• /help - Display this help guide\n\n"
        "💡 <i>Tip: Send any document, photo, or video directly to this chat, and it will be automatically encrypted and saved to <code>/Inbox</code>!</i>"
    )
    await message.answer(welcome_text, parse_mode=ParseMode.HTML)


@router.message(Command("help"))
async def cmd_help(message: types.Message):
    await cmd_start(message)


@router.message(Command("status"))
async def cmd_status(message: types.Message):
    if not is_authorized(message.from_user.id):
        return

    crypto = CryptoEngine(settings.NAS_MASTER_PASSWORD, salt=settings.NAS_ENCRYPTION_SALT or None)
    vfs = VirtualFileSystem(crypto)

    async with async_session_factory() as session:
        stats = await vfs.get_storage_stats(session)

    size_mb = round(stats["total_bytes"] / (1024 * 1024), 2)
    size_gb = round(stats["total_bytes"] / (1024 * 1024 * 1024), 2)

    status_text = (
        "<b>📊 Telegram-NAS Storage Status</b>\n\n"
        f"• <b>Files Stored:</b> {stats['total_files']}\n"
        f"• <b>Directories:</b> {stats['total_directories']}\n"
        f"• <b>Total Plaintext Size:</b> {size_mb} MB ({size_gb} GB)\n"
        f"• <b>Encrypted Chunks in Telegram:</b> {stats['total_chunks']}\n"
        f"• <b>Trash Items:</b> {stats['trash_items']}\n"
        f"• <b>Encryption:</b> AES-256-GCM (Zero-Knowledge)\n"
        f"• <b>WebNAS Dashboard:</b> http://{settings.SERVER_HOST}:{settings.SERVER_PORT}\n"
        f"• <b>WebDAV Finder Mount:</b> http://127.0.0.1:{settings.WEBDAV_PORT}\n"
    )
    await message.answer(status_text, parse_mode=ParseMode.HTML)


@router.message(Command("ls"))
async def cmd_ls(message: types.Message):
    if not is_authorized(message.from_user.id):
        return

    parts = message.text.strip().split(maxsplit=1)
    target_path = parts[1] if len(parts) > 1 else "/"

    crypto = CryptoEngine(settings.NAS_MASTER_PASSWORD, salt=settings.NAS_ENCRYPTION_SALT or None)
    vfs = VirtualFileSystem(crypto)

    async with async_session_factory() as session:
        items = await vfs.list_directory(session, path=target_path)

    if not items:
        await message.answer(f"📁 Directory <code>{target_path}</code> is empty or does not exist.", parse_mode=ParseMode.HTML)
        return

    lines = [f"<b>📂 Directory:</b> <code>{target_path}</code>\n"]
    for item in items:
        if item.is_directory:
            lines.append(f"📁 <b>{item.name}/</b>")
        else:
            mb = round(item.size / (1024 * 1024), 2)
            lines.append(f"📄 {item.name} ({mb} MB)")

    await message.answer("\n".join(lines), parse_mode=ParseMode.HTML)


@router.message(Command("search"))
async def cmd_search(message: types.Message):
    if not is_authorized(message.from_user.id):
        return

    parts = message.text.strip().split(maxsplit=1)
    if len(parts) < 2:
        await message.answer("Please specify a search query: <code>/search &lt;query&gt;</code>", parse_mode=ParseMode.HTML)
        return

    query = parts[1]
    crypto = CryptoEngine(settings.NAS_MASTER_PASSWORD, salt=settings.NAS_ENCRYPTION_SALT or None)
    vfs = VirtualFileSystem(crypto)

    async with async_session_factory() as session:
        results = await vfs.search_nodes(session, query=query)

    if not results:
        await message.answer(f"🔍 No files found matching <code>{query}</code>.", parse_mode=ParseMode.HTML)
        return

    lines = [f"<b>🔍 Search results for:</b> <code>{query}</code>\n"]
    for item in results[:15]:
        icon = "📁" if item.is_directory else "📄"
        lines.append(f"{icon} <code>{item.path}</code> ({round(item.size / 1024, 1)} KB)")

    await message.answer("\n".join(lines), parse_mode=ParseMode.HTML)


@router.message(F.document | F.photo | F.video | F.audio)
async def handle_direct_file_upload(message: types.Message, bot: Bot):
    """
    Handles files sent directly to the bot. Encrypts, chunks,
    and stores them into the /Inbox directory of the NAS.
    """
    if not is_authorized(message.from_user.id):
        return

    # Determine file object
    tg_file = None
    filename = "uploaded_file"
    mime_type = "application/octet-stream"

    if message.document:
        tg_file = message.document
        filename = message.document.file_name or "document"
        mime_type = message.document.mime_type or mime_type
    elif message.video:
        tg_file = message.video
        filename = message.video.file_name or f"video_{message.video.file_unique_id}.mp4"
        mime_type = message.video.mime_type or "video/mp4"
    elif message.audio:
        tg_file = message.audio
        filename = message.audio.file_name or f"audio_{message.audio.file_unique_id}.mp3"
        mime_type = message.audio.mime_type or "audio/mpeg"
    elif message.photo:
        tg_file = message.photo[-1]  # Highest resolution
        filename = f"photo_{tg_file.file_unique_id}.jpg"
        mime_type = "image/jpeg"

    if not tg_file:
        return

    status_msg = await message.answer(f"⏳ Receiving <code>{filename}</code>...", parse_mode=ParseMode.HTML)

    try:
        # Download from Telegram
        file_io = io.BytesIO()
        await bot.download(tg_file, destination=file_io)
        raw_bytes = file_io.getvalue()
        file_size = len(raw_bytes)

        await status_msg.edit_text(f"🔒 Encrypting & chunking <code>{filename}</code>...", parse_mode=ParseMode.HTML)

        # Setup crypto & chunker
        crypto = CryptoEngine(settings.NAS_MASTER_PASSWORD, salt=settings.NAS_ENCRYPTION_SALT or None)
        chunker = FileChunker(crypto, chunk_size_bytes=settings.chunk_size_bytes)
        tg_client = TelegramStorageClient()
        vfs = VirtualFileSystem(crypto)

        file_key = CryptoEngine.generate_file_key()

        uploaded_chunks: list[tuple[str, Optional[int]]] = []
        async with async_session_factory() as session:
            # Create file node in /Inbox
            file_node = await vfs.create_file_node(
                session=session,
                parent_path="/Inbox",
                filename=filename,
                size=file_size,
                mime_type=mime_type,
                file_key=file_key,
            )

            try:
                # Split, encrypt, and upload chunks
                stream = io.BytesIO(raw_bytes)
                for chunk in chunker.chunk_stream(stream, file_key=file_key):
                    chunk_name = f"{file_node.id}_{chunk.chunk_index}.bin"
                    tg_file_id, tg_msg_id = await tg_client.upload_chunk(
                        chunk.encrypted_data,
                        chunk_name=chunk_name,
                        caption=f"Encrypted Chunk {chunk.chunk_index} for {filename}",
                    )
                    uploaded_chunks.append((tg_file_id, tg_msg_id))
                    await vfs.add_chunk_record(
                        session=session,
                        node_id=file_node.id,
                        chunk_index=chunk.chunk_index,
                        tg_file_id=tg_file_id,
                        tg_message_id=tg_msg_id,
                        plaintext_size=chunk.plaintext_size,
                        encrypted_size=chunk.encrypted_size,
                        iv=chunk.iv,
                        tag=chunk.tag,
                        sha256_hash=chunk.sha256_hash,
                    )
            except Exception as upload_err:
                logger.error(
                    "Bot upload failed for '%s': %s. Rolling back file node and partial chunks...",
                    filename,
                    upload_err,
                )
                try:
                    await vfs.delete_node(session, file_node.id, permanent=True)
                except Exception as rollback_err:
                    logger.error("Failed to delete node %s during bot rollback: %s", file_node.id, rollback_err)

                for tg_file_id, tg_msg_id in uploaded_chunks:
                    if tg_msg_id:
                        try:
                            await tg_client.delete_message(tg_msg_id)
                        except Exception:
                            pass
                raise upload_err

        await status_msg.edit_text(
            f"✅ <b>Successfully stored!</b>\n"
            f"• <b>Path:</b> <code>/Inbox/{filename}</code>\n"
            f"• <b>Size:</b> {round(file_size / 1024, 1)} KB\n"
            f"• <b>Status:</b> Zero-Knowledge Encrypted",
            parse_mode=ParseMode.HTML,
        )

    except Exception as e:
        logger.error("Error processing file upload from bot: %s", e, exc_info=True)
        if isinstance(e, TelegramAuthError):
            await status_msg.edit_text("❌ <b>Upload failed</b>: Telegram bot token is unauthorized. Please verify .env.", parse_mode=ParseMode.HTML)
        elif isinstance(e, TelegramPermissionError):
            await status_msg.edit_text(f"❌ <b>Upload failed</b>: Bot cannot access storage channel ({e.description}).", parse_mode=ParseMode.HTML)
        else:
            await status_msg.edit_text(f"❌ Failed to process upload: {e}")


def create_bot_dispatcher() -> Tuple[Optional[Bot], Dispatcher]:
    """Creates the Bot and Dispatcher instances."""
    if not settings.TELEGRAM_BOT_TOKEN or settings.TELEGRAM_BOT_TOKEN == "placeholder_token":
        logger.warning("TELEGRAM_BOT_TOKEN is not configured or placeholder. Bot polling will not start.")
        return None, Dispatcher()

    bot = Bot(
        token=settings.TELEGRAM_BOT_TOKEN,
        default=DefaultBotProperties(parse_mode=ParseMode.HTML),
    )
    dp = Dispatcher()
    dp.include_router(router)
    return bot, dp
