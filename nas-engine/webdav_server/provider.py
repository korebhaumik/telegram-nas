import io
import tempfile
import asyncio
import time
from datetime import datetime, timezone
import logging
from typing import Optional, List
from wsgidav.dav_provider import DAVProvider, DAVCollection, DAVNonCollection
from wsgidav.dav_error import DAVError, HTTP_NOT_FOUND, HTTP_FORBIDDEN
from wsgidav.wsgidav_app import WsgiDAVApp
from cheroot import wsgi

from config import settings
from database.session import async_session_factory
from core.crypto import CryptoEngine, get_crypto_engine
from core.chunker import FileChunker
from core.vfs import VirtualFileSystem, normalize_path
from core.cache import ChunkCacheManager
from telegram_driver.client import TelegramStorageClient

logger = logging.getLogger(__name__)


def run_async(coro):
    """Utility to run an async coroutine synchronously inside WSGI threads."""
    try:
        loop = asyncio.get_event_loop()
        if loop.is_running():
            import nest_asyncio
            nest_asyncio.apply()
            return loop.run_until_complete(coro)
        return loop.run_until_complete(coro)
    except RuntimeError:
        new_loop = asyncio.new_event_loop()
        try:
            asyncio.set_event_loop(new_loop)
            return new_loop.run_until_complete(coro)
        finally:
            new_loop.close()


OS_METADATA_FILES = {
    ".DS_Store",
    ".localized",
    "Thumbs.db",
    "desktop.ini",
    ".Spotlight-V100",
    ".Trashes",
    ".fseventsd",
}


def is_os_metadata_file(name: str) -> bool:
    """Checks if a filename is an OS metadata sidecar (like macOS ._* or .DS_Store)."""
    return name.startswith("._") or name in OS_METADATA_FILES


class VirtualMetadataDAVFile(DAVNonCollection):
    """
    Virtual in-memory dummy file for OS metadata (.DS_Store, ._*).
    Satisfies Finder requests instantly without writing to DB or Telegram.
    """
    def __init__(self, path: str, environ: dict, provider: "TelegramDAVProvider", content: bytes = b""):
        super().__init__(path, environ)
        self.provider = provider
        self._content = content
        self._mtime = time.time()

    def get_display_name(self):
        parts = [p for p in self.path.split("/") if p]
        return parts[-1] if parts else ""

    def get_content_length(self):
        return len(self._content)

    def get_content_type(self):
        return "application/octet-stream"

    def support_etag(self):
        return True

    def get_etag(self):
        return f"meta-{len(self._content)}-{int(self._mtime)}"

    def support_ranges(self):
        return False

    def get_last_modified(self):
        return self._mtime

    def get_creation_date(self):
        return self._mtime

    def set_last_modified(self, dest_path, time_stamp, *, dry_run):
        if not dry_run:
            self._mtime = time_stamp
        return True

    def get_content(self):
        return io.BytesIO(self._content)

    def begin_write(self, content_type=None):
        return WebDAVUploadBuffer(self.path, self.provider)

    def delete(self):
        pass


class TelegramDAVFile(DAVNonCollection):
    def __init__(self, path: str, environ: dict, node_id: int, provider: "TelegramDAVProvider"):
        super().__init__(path, environ)
        self.node_id = node_id
        self.provider = provider

    def get_display_name(self):
        parts = [p for p in self.path.split("/") if p]
        return parts[-1] if parts else ""

    def get_content_length(self):
        async def _get_len():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                return node.size if node else 0
        return run_async(_get_len())

    def get_content_type(self):
        async def _get_type():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                return node.mime_type if node else "application/octet-stream"
        return run_async(_get_type())

    def support_etag(self):
        return True

    def get_etag(self):
        async def _get_etag():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if not node:
                    return f"{self.node_id}-0"
                ts = int(node.updated_at.timestamp()) if node.updated_at else 0
                return f"{self.node_id}-{node.size}-{ts}"
        return run_async(_get_etag())

    def support_ranges(self):
        return True

    def get_last_modified(self):
        async def _get_mtime():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if node and node.updated_at:
                    return node.updated_at.timestamp()
                return time.time()
        return run_async(_get_mtime())

    def get_creation_date(self):
        async def _get_ctime():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if node and node.created_at:
                    return node.created_at.timestamp()
                return time.time()
        return run_async(_get_ctime())

    def set_last_modified(self, dest_path, time_stamp, *, dry_run):
        if dry_run:
            return True
        async def _set_mtime():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if node:
                    node.updated_at = datetime.fromtimestamp(time_stamp, tz=timezone.utc)
                    await session.commit()
        run_async(_set_mtime())
        return True

    def get_content(self):
        """Streams decrypted bytes to the WebDAV client with bounded memory."""
        async def _download_all():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if not node:
                    return io.BytesIO(b"")

                file_key = None
                if node.encrypted_cek is not None and node.cek_iv is not None:
                    file_key = self.provider.crypto.unwrap_file_key(node.encrypted_cek, node.cek_iv)

                chunks = sorted(node.chunks, key=lambda c: c.chunk_index)
                spool = tempfile.SpooledTemporaryFile(max_size=10 * 1024 * 1024, mode="w+b")
                for chunk in chunks:
                    data = await self.provider.cache_mgr.get_chunk(chunk.tg_file_id)
                    if not data:
                        data = await self.provider.tg_client.download_chunk(chunk.tg_file_id)
                        await self.provider.cache_mgr.put_chunk(chunk.tg_file_id, data)
                    decrypted = self.provider.crypto.decrypt_chunk(data, chunk.iv, key=file_key)
                    spool.write(decrypted)
                spool.seek(0)
                return spool

        return run_async(_download_all())

    def begin_write(self, content_type=None):
        """Returns a buffer for Finder to write content into."""
        return WebDAVUploadBuffer(self.path, self.provider)

    def delete(self):
        async def _del():
            async with async_session_factory() as session:
                chunks = await self.provider.vfs.delete_node(session, self.node_id, permanent=True)
                for c in chunks:
                    if c.tg_message_id:
                        await self.provider.tg_client.delete_message(c.tg_message_id)
        run_async(_del())

    def handle_move(self, dest_path: str) -> bool:
        """Native rename/move handler for WebDAV MOVE requests on files."""
        async def _move():
            clean_dest = normalize_path(dest_path)
            parts = [p for p in clean_dest.strip().split("/") if p]
            if not parts:
                return False
            new_name = parts[-1]
            parent_dir_path = "/" + "/".join(parts[:-1]) if len(parts) > 1 else "/"

            async with async_session_factory() as session:
                target_parent = await self.provider.vfs.get_node_by_path(session, parent_dir_path)
                if not target_parent or not target_parent.is_directory:
                    target_parent = await self.provider.vfs.create_directory(session, parent_dir_path)

                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if not node:
                    return False

                # If dest exists, delete it first
                existing_dest = await self.provider.vfs.get_node_by_path(session, clean_dest)
                if existing_dest and existing_dest.id != node.id:
                    await self.provider.vfs.delete_node(session, existing_dest.id, permanent=True)

                if node.parent_id != target_parent.id:
                    await self.provider.vfs.move_node(session, node.id, target_parent.id)
                if node.name != new_name:
                    await self.provider.vfs.rename_node(session, node.id, new_name)
                return True

        return run_async(_move())

    def handle_copy(self, dest_path: str, depth_infinity: bool) -> bool:
        """Native copy handler for WebDAV COPY requests on files."""
        async def _copy():
            clean_dest = normalize_path(dest_path)
            parts = [p for p in clean_dest.strip().split("/") if p]
            if not parts:
                return False
            new_name = parts[-1]
            parent_dir_path = "/" + "/".join(parts[:-1]) if len(parts) > 1 else "/"

            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if not node:
                    return False

                new_file = await self.provider.vfs.create_file_node(
                    session=session,
                    parent_path=parent_dir_path,
                    filename=new_name,
                    size=node.size,
                    mime_type=node.mime_type,
                    sha256_hash=node.sha256_hash,
                )
                new_file.encrypted_cek = node.encrypted_cek
                new_file.cek_iv = node.cek_iv

                for chunk in node.chunks:
                    await self.provider.vfs.add_chunk_record(
                        session=session,
                        node_id=new_file.id,
                        chunk_index=chunk.chunk_index,
                        tg_file_id=chunk.tg_file_id,
                        tg_message_id=chunk.tg_message_id,
                        plaintext_size=chunk.plaintext_size,
                        encrypted_size=chunk.encrypted_size,
                        iv=chunk.iv,
                        tag=chunk.tag,
                        sha256_hash=chunk.sha256_hash,
                    )
                return True

        return run_async(_copy())

    def copy_move_single(self, dest_path: str, *, is_move: bool):
        return self.handle_move(dest_path) if is_move else self.handle_copy(dest_path, False)


class WebDAVUploadBuffer:
    """
    Spool-backed buffer that spills to disk if >10MB to avoid OOM on constrained RAM (e.g. 512MB).
    Streams encrypted chunks in chunk_size_bytes increments without buffering the full file in memory.
    """
    def __init__(self, path: str, provider: "TelegramDAVProvider"):
        self.vfs_path = path
        self.provider = provider
        self._spool = tempfile.SpooledTemporaryFile(max_size=10 * 1024 * 1024, mode="w+b")
        self._closed = False

    def write(self, b: bytes):
        return self._spool.write(b)

    def tell(self):
        return self._spool.tell()

    def seek(self, offset: int, whence: int = io.SEEK_SET):
        return self._spool.seek(offset, whence)

    def flush(self):
        return self._spool.flush()

    def close(self):
        if self._closed:
            return
        self._closed = True

        self._spool.seek(0, io.SEEK_END)
        data_size = self._spool.tell()
        self._spool.seek(0)

        if data_size == 0 and self.vfs_path.endswith("/"):
            self._spool.close()
            return

        async def _commit_upload():
            try:
                parts = [p for p in self.vfs_path.strip().split("/") if p]
                if not parts:
                    return
                filename = parts[-1]
                parent_dir = "/" + "/".join(parts[:-1]) if len(parts) > 1 else "/"

                # Ignore and swallow OS metadata uploads (.DS_Store, ._*)
                if is_os_metadata_file(filename):
                    logger.debug("Swallowed OS metadata file upload: %s (%d bytes)", self.vfs_path, data_size)
                    return

                file_key = self.provider.crypto.generate_file_key()
                uploaded_chunks: list[tuple[str, Optional[int]]] = []
                async with async_session_factory() as session:
                    file_node = await self.provider.vfs.create_file_node(
                        session=session,
                        parent_path=parent_dir,
                        filename=filename,
                        size=data_size,
                        file_key=file_key,
                    )

                    if data_size > 0:
                        try:
                            for chunk in self.provider.chunker.chunk_stream(
                                self._spool, file_key=file_key, chunk_size_bytes=settings.chunk_size_bytes
                            ):
                                chunk_name = f"{file_node.id}_{chunk.chunk_index}.bin"
                                tg_file_id, tg_msg_id = await self.provider.tg_client.upload_chunk(
                                    chunk_data=chunk.encrypted_data,
                                    chunk_name=chunk_name,
                                    caption=f"WebDAV chunk {chunk.chunk_index} for {filename}",
                                )
                                uploaded_chunks.append((tg_file_id, tg_msg_id))
                                await self.provider.cache_mgr.put_chunk(tg_file_id, chunk.encrypted_data)
                                await self.provider.vfs.add_chunk_record(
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
                                "WebDAV upload failed for '%s': %s. Rolling back file node and partial chunks...",
                                filename,
                                upload_err,
                            )
                            try:
                                await self.provider.vfs.delete_node(session, file_node.id, permanent=True)
                            except Exception as rollback_err:
                                logger.error("Failed to delete node %s during WebDAV rollback: %s", file_node.id, rollback_err)

                            for tg_file_id, tg_msg_id in uploaded_chunks:
                                try:
                                    if tg_msg_id:
                                        await self.provider.tg_client.delete_message(tg_msg_id)
                                    await self.provider.cache_mgr.remove_chunk(tg_file_id)
                                except Exception:
                                    pass
                            raise
            finally:
                self._spool.close()

        run_async(_commit_upload())


class TelegramDAVCollection(DAVCollection):
    def __init__(self, path: str, environ: dict, node_id: int, provider: "TelegramDAVProvider"):
        super().__init__(path, environ)
        self.node_id = node_id
        self.provider = provider

    def get_display_name(self):
        parts = [p for p in self.path.split("/") if p]
        return parts[-1] if parts else "/"

    def get_member_names(self) -> List[str]:
        async def _get_members():
            async with async_session_factory() as session:
                items = await self.provider.vfs.list_directory(session, parent_id=self.node_id)
                return [i.name for i in items if not i.is_trash and not is_os_metadata_file(i.name)]
        return run_async(_get_members())

    def get_last_modified(self):
        async def _get_mtime():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if node and node.updated_at:
                    return node.updated_at.timestamp()
                return time.time()
        return run_async(_get_mtime())

    def get_creation_date(self):
        async def _get_ctime():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if node and node.created_at:
                    return node.created_at.timestamp()
                return time.time()
        return run_async(_get_ctime())

    def set_last_modified(self, dest_path, time_stamp, *, dry_run):
        if dry_run:
            return True
        async def _set_mtime():
            async with async_session_factory() as session:
                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if node:
                    node.updated_at = datetime.fromtimestamp(time_stamp, tz=timezone.utc)
                    await session.commit()
        run_async(_set_mtime())
        return True

    def get_member(self, name: str):
        child_path = normalize_path(f"{self.path}/{name}")
        return self.provider.get_resource_inst(child_path, self.environ)

    def create_collection(self, name: str):
        child_path = normalize_path(f"{self.path}/{name}")
        async def _mkdir():
            async with async_session_factory() as session:
                await self.provider.vfs.create_directory(session, child_path)
        run_async(_mkdir())
        return self.get_member(name)

    def create_empty_resource(self, name: str):
        child_path = normalize_path(f"{self.path}/{name}")
        if is_os_metadata_file(name):
            return VirtualMetadataDAVFile(child_path, self.environ, self.provider)

        async def _touch():
            async with async_session_factory() as session:
                node = await self.provider.vfs.create_file_node(
                    session=session,
                    parent_path=self.path,
                    filename=name,
                    size=0,
                )
                return node.id
        node_id = run_async(_touch())
        return TelegramDAVFile(child_path, self.environ, node_id, self.provider)

    def delete(self):
        if self.path == "/":
            raise DAVError(HTTP_FORBIDDEN)
        async def _del():
            async with async_session_factory() as session:
                await self.provider.vfs.delete_node(session, self.node_id, permanent=True)
        run_async(_del())

    def support_recursive_delete(self) -> bool:
        return True

    def support_recursive_move(self, dest_path: str) -> bool:
        return True

    def handle_move(self, dest_path: str) -> bool:
        """Native rename/move handler for WebDAV MOVE requests on folders."""
        async def _move():
            clean_dest = normalize_path(dest_path)
            parts = [p for p in clean_dest.strip().split("/") if p]
            if not parts:
                return False
            new_name = parts[-1]
            parent_dir_path = "/" + "/".join(parts[:-1]) if len(parts) > 1 else "/"

            async with async_session_factory() as session:
                target_parent = await self.provider.vfs.get_node_by_path(session, parent_dir_path)
                if not target_parent or not target_parent.is_directory:
                    target_parent = await self.provider.vfs.create_directory(session, parent_dir_path)

                node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if not node or not node.is_directory:
                    return False

                # If dest exists, delete it first
                existing_dest = await self.provider.vfs.get_node_by_path(session, clean_dest)
                if existing_dest and existing_dest.id != node.id:
                    await self.provider.vfs.delete_node(session, existing_dest.id, permanent=True)

                if node.parent_id != target_parent.id:
                    await self.provider.vfs.move_node(session, node.id, target_parent.id)
                if node.name != new_name:
                    await self.provider.vfs.rename_node(session, node.id, new_name)
                return True

        return run_async(_move())

    def handle_copy(self, dest_path: str, depth_infinity: bool) -> bool:
        """Native copy handler for WebDAV COPY requests on folders."""
        async def _copy():
            clean_dest = normalize_path(dest_path)
            async with async_session_factory() as session:
                await self.provider.vfs.create_directory(session, clean_dest)
                return True
        return run_async(_copy())

    def copy_move_single(self, dest_path: str, *, is_move: bool):
        return self.handle_move(dest_path) if is_move else self.handle_copy(dest_path, False)


class TelegramDAVProvider(DAVProvider):
    """Custom WsgiDAV Provider mapping WebDAV requests to the Telegram-NAS VFS."""

    def __init__(self):
        super().__init__()
        self.share_path = ""
        self.mount_path = ""
        self.crypto = get_crypto_engine()
        self.vfs = VirtualFileSystem(self.crypto)
        self.chunker = FileChunker(self.crypto, chunk_size_bytes=settings.chunk_size_bytes)
        self.tg_client = TelegramStorageClient()
        self.cache_mgr = ChunkCacheManager()

    def get_resource_inst(self, path: str, environ: dict):
        clean_path = normalize_path(path)
        parts = [p for p in clean_path.split("/") if p]
        if parts and is_os_metadata_file(parts[-1]):
            return VirtualMetadataDAVFile(clean_path, environ, self)

        async def _lookup():
            async with async_session_factory() as session:
                return await self.vfs.get_node_by_path(session, clean_path)

        node = run_async(_lookup())
        if not node or node.is_trash:
            return None

        if node.is_directory:
            return TelegramDAVCollection(clean_path, environ, node.id, self)
        else:
            return TelegramDAVFile(clean_path, environ, node.id, self)


_webdav_server_instance: Optional[wsgi.Server] = None


def get_webdav_app(mount_path: Optional[str] = None) -> WsgiDAVApp:
    """Builds and returns a WsgiDAV WSGI application configured for Telegram-NAS."""
    user_cred = {
        settings.WEBDAV_USERNAME: {
            "password": settings.WEBDAV_PASSWORD,
            "roles": ["editor", "admin", "*"],
        }
    }
    config = {
        "provider_mapping": {"/": TelegramDAVProvider()},
        "simple_dc": {
            "user_mapping": {
                "/": user_cred,
                "*": user_cred,
            }
        },
        "verbose": 1,
    }
    if mount_path:
        config["mount_path"] = mount_path
    return WsgiDAVApp(config)


def start_webdav_server(host: str = "127.0.0.1", port: int = 8081):
    """Starts the WebDAV server in a background thread."""
    global _webdav_server_instance
    app = get_webdav_app(mount_path=None)
    server = wsgi.Server((host, port), app)
    server.shutdown_timeout = 1
    _webdav_server_instance = server
    logger.info("Starting WebDAV server for Finder mount on http://%s:%s", host, port)
    try:
        server.start()
    except Exception as e:
        logger.error("WebDAV server stopped with error: %s", e)
    finally:
        _webdav_server_instance = None


def stop_webdav_server():
    """Gracefully stops the WebDAV Cheroot server instance."""
    global _webdav_server_instance
    if _webdav_server_instance is not None:
        logger.info("Stopping WebDAV server on port %s...", settings.WEBDAV_PORT)
        try:
            _webdav_server_instance.stop()
        except Exception as e:
            logger.warning("Error stopping WebDAV server: %s", e)
        _webdav_server_instance = None
