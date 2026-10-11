"""One-way local sync with a durable journal and periodic reconciliation.

Remote edits are conflicts, not silently overwritten. File snapshots must be
stable before publication; deletions are reconciled after downtime too.
"""
import asyncio
import hashlib
import logging
import mimetypes
import tempfile
from pathlib import Path
from sqlalchemy import select
from config import settings
from database.session import async_session_factory
from database.models import SyncEntry
from core.crypto import get_crypto_engine
from core.vfs import VirtualFileSystem, normalize_path, VFSError
from core.cache import ChunkCacheManager
from core.uploads import UploadService, AsyncReader
from telegram_driver.client import TelegramStorageClient

logger = logging.getLogger(__name__)


class LocalSyncDaemon:
    def __init__(self, watch_dir=None):
        self.watch_dir = Path(watch_dir or settings.resolved_sync_folder).resolve()
        self.crypto = get_crypto_engine()
        self.vfs = VirtualFileSystem(self.crypto)
        self.tg_client = TelegramStorageClient()
        self.service = UploadService(self.crypto, self.tg_client, ChunkCacheManager(), async_session_factory)
        self._running = False

    def visible(self, path):
        return not path.is_symlink() and not any(part.startswith(".") for part in path.relative_to(self.watch_dir).parts)

    async def start(self):
        self._running = True
        try:
            while self._running:
                try:
                    await self.initial_sync()
                except Exception as exc:
                    logger.warning("Sync reconciliation failed; retrying: %s", exc)
                await asyncio.sleep(5)
        finally:
            self._running = False
            await self.tg_client.close()

    def stop(self):
        self._running = False

    async def initial_sync(self):
        paths = await asyncio.to_thread(lambda: [p for p in self.watch_dir.rglob("*") if self.visible(p)])
        present = set()
        for path in paths:
            virtual = normalize_path("/" + path.relative_to(self.watch_dir).as_posix())
            present.add(virtual)
            try:
                if path.is_dir():
                    async with async_session_factory() as session:
                        node = await self.vfs.create_directory(session, virtual)
                        tracked = await session.get(SyncEntry, virtual)
                        if not tracked:
                            session.add(SyncEntry(path=virtual, sha256_hash="<directory>", node_id=node.id, revision=node.revision))
                            await session.commit()
                elif path.is_file():
                    await self.sync_file(path)
            except Exception as exc:
                logger.warning("Local sync conflict/failure for %s: %s", virtual, exc)
        async with async_session_factory() as session:
            tracked = list((await session.scalars(select(SyncEntry))).all())
        for entry in tracked:
            if entry.path not in present:
                await self.delete_remote_file(self.watch_dir / entry.path.lstrip("/"))

    async def handle_change(self, change_type, path):
        # Retained for callers; reconciliation also covers missed/offline events.
        await self.initial_sync()

    async def sync_file(self, path):
        virtual = normalize_path("/" + path.relative_to(self.watch_dir).as_posix())
        spool = tempfile.SpooledTemporaryFile(max_size=10*1024*1024, mode="w+b")
        def snapshot():
            before = path.stat()
            digest = hashlib.sha256()
            with path.open("rb") as source:
                while data := source.read(1024*1024):
                    digest.update(data)
                    spool.write(data)
            after = path.stat()
            if (before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns):
                raise VFSError("File changed while being read; retrying next scan")
            spool.seek(0)
            return digest.hexdigest()
        try:
            digest = await asyncio.to_thread(snapshot)
            async with async_session_factory() as session:
                tracked = await session.get(SyncEntry, virtual)
                remote = await self.vfs.get_node_by_path(session, virtual)
                expected = (remote.id, remote.revision) if remote else (None, None)
                if remote and remote.sha256_hash == digest and not remote.is_trash:
                    if not tracked:
                        session.add(SyncEntry(path=virtual, sha256_hash=digest, node_id=remote.id, revision=remote.revision))
                    else:
                        tracked.sha256_hash, tracked.node_id, tracked.revision = digest, remote.id, remote.revision
                    await session.commit()
                    return
                if tracked and remote is None:
                    raise VFSError("Remote file was removed or moved; refusing to recreate it automatically")
                if remote and (not tracked or (tracked.node_id, tracked.revision) != expected):
                    raise VFSError("Remote file changed; refusing to overwrite it")
            parent, name = virtual.rsplit("/", 1)
            node = await self.service.upload(AsyncReader(spool), parent or "/", name,
                      mimetypes.guess_type(name)[0] or "application/octet-stream", expected=expected)
            async with async_session_factory() as session:
                tracked = await session.get(SyncEntry, virtual)
                if not tracked:
                    tracked = SyncEntry(path=virtual)
                    session.add(tracked)
                tracked.sha256_hash, tracked.node_id, tracked.revision = digest, node.id, node.revision
                await session.commit()
        finally:
            spool.close()

    async def delete_remote_file(self, path):
        virtual = normalize_path("/" + path.relative_to(self.watch_dir).as_posix())
        try:
            async with async_session_factory() as session:
                entry = await session.get(SyncEntry, virtual)
                if not entry:
                    return
                node = await self.vfs.get_node_by_path(session, virtual)
                if node and (node.id, node.revision) != (entry.node_id, entry.revision):
                    raise VFSError("Remote file changed; refusing to delete it")
                if node:
                    await self.vfs.delete_node(session, node.id)
                await session.delete(entry)
                await session.commit()
        except VFSError as exc:
            logger.warning("Local deletion conflict: %s", exc)
