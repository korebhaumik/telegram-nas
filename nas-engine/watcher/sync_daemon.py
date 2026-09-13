import asyncio
import io
import logging
from pathlib import Path
from typing import Optional
from watchfiles import awatch, Change

from config import settings
from database.session import async_session_factory
from core.crypto import CryptoEngine
from core.chunker import FileChunker
from core.vfs import VirtualFileSystem, normalize_path
from telegram_driver.client import TelegramStorageClient

logger = logging.getLogger(__name__)


class LocalSyncDaemon:
    """
    Watches a local macOS directory and synchronizes changes to the Telegram-NAS.
    """

    def __init__(self, watch_dir: Optional[Path] = None):
        self.watch_dir = watch_dir or settings.resolved_sync_folder
        self.crypto = CryptoEngine(settings.NAS_MASTER_PASSWORD, salt=settings.NAS_ENCRYPTION_SALT or None)
        self.vfs = VirtualFileSystem(self.crypto)
        self.chunker = FileChunker(self.crypto, chunk_size_bytes=settings.chunk_size_bytes)
        self.tg_client = TelegramStorageClient()
        self._running = False

    async def start(self):
        self._running = True
        logger.info("Starting Local Folder Watcher on %s", self.watch_dir)

        # Initial scan to sync any files already in folder
        await self.initial_sync()

        # Watch for changes
        try:
            async for changes in awatch(self.watch_dir):
                if not self._running:
                    break
                for change_type, path_str in changes:
                    await self.handle_change(change_type, Path(path_str))
        except asyncio.CancelledError:
            logger.info("Local folder watcher stopped")
        except Exception as e:
            logger.error("Error in folder watcher: %s", e, exc_info=True)

    def stop(self):
        self._running = False

    async def initial_sync(self):
        """Scans the local watch folder and uploads any files not yet in Telegram-NAS."""
        for file_path in self.watch_dir.rglob("*"):
            if file_path.is_file() and not file_path.name.startswith("."):
                await self.sync_file(file_path)

    async def handle_change(self, change_type: Change, file_path: Path):
        # Ignore hidden/system files (e.g. .DS_Store)
        if file_path.name.startswith(".") or "/." in str(file_path):
            return

        if change_type in (Change.added, Change.modified):
            if file_path.is_file():
                await self.sync_file(file_path)
        elif change_type == Change.deleted:
            await self.delete_remote_file(file_path)

    async def sync_file(self, file_path: Path):
        try:
            rel_path = file_path.relative_to(self.watch_dir)
            vfs_parent = "/" + str(rel_path.parent) if str(rel_path.parent) != "." else "/"
            vfs_parent = normalize_path(vfs_parent)
            vfs_path = normalize_path(f"{vfs_parent}/{file_path.name}")

            stat = file_path.stat()
            file_size = stat.st_size

            async with async_session_factory() as session:
                existing = await self.vfs.get_node_by_path(session, vfs_path)
                if existing and existing.size == file_size:
                    # Already up to date
                    return

                logger.info("Syncing local file: %s (%d bytes) -> %s", file_path.name, file_size, vfs_path)

                file_key = CryptoEngine.generate_file_key()
                file_node = await self.vfs.create_file_node(
                    session=session,
                    parent_path=vfs_parent,
                    filename=file_path.name,
                    size=file_size,
                    file_key=file_key,
                )

                with open(file_path, "rb") as f:
                    for chunk in self.chunker.chunk_stream(f, file_key=file_key):
                        chunk_name = f"{file_node.id}_{chunk.chunk_index}.bin"
                        tg_file_id, tg_msg_id = await self.tg_client.upload_chunk(
                            chunk_data=chunk.encrypted_data,
                            chunk_name=chunk_name,
                            caption=f"Sync chunk {chunk.chunk_index} for {file_path.name}"
                        )
                        await self.vfs.add_chunk_record(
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

                logger.info("Synced: %s", vfs_path)

        except Exception as e:
            logger.error("Failed to sync file %s: %s", file_path, e)

    async def delete_remote_file(self, file_path: Path):
        try:
            rel_path = file_path.relative_to(self.watch_dir)
            vfs_path = normalize_path("/" + str(rel_path))
            async with async_session_factory() as session:
                node = await self.vfs.get_node_by_path(session, vfs_path)
                if node:
                    logger.info("Moving deleted local file to trash in VFS: %s", vfs_path)
                    await self.vfs.delete_node(session, node.id, permanent=False)
        except Exception as e:
            logger.error("Failed to delete remote file for %s: %s", file_path, e)
