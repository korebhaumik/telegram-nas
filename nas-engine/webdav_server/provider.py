"""WebDAV adapter; all async IO is submitted to one service event loop."""
import asyncio
import bisect
import io
import logging
import tempfile
import threading
import time
from datetime import datetime, timezone
from sqlalchemy import select, update, delete
from wsgidav.dav_provider import DAVProvider, DAVCollection, DAVNonCollection
from wsgidav.dav_error import DAVError
from wsgidav.wsgidav_app import WsgiDAVApp
from cheroot import wsgi
from config import settings
from database.session import async_session_factory
from database.identity import allocate_node_id
from database.models import FileNode, FileChunk
from core.crypto import get_crypto_engine
from core.cache import ChunkCacheManager
from core.vfs import VirtualFileSystem, normalize_path, VFSError, public_path
from core.uploads import UploadService, AsyncReader
from telegram_driver.client import TelegramStorageClient

logger = logging.getLogger(__name__)
_service_loop = None
_loop_lock = threading.Lock()
_providers = []


def set_async_loop(loop):
    global _service_loop
    _service_loop = loop


def run_async(coro):
    global _service_loop
    with _loop_lock:
        if _service_loop is None or _service_loop.is_closed():
            _service_loop = asyncio.new_event_loop()
            threading.Thread(target=_service_loop.run_forever, daemon=True, name="WebDAVAsyncLoop").start()
    try:
        if asyncio.get_running_loop() is _service_loop:
            coro.close()
            raise RuntimeError("Synchronous WebDAV must run in a worker thread")
    except RuntimeError as exc:
        if str(exc) != "no running event loop":
            raise
    try:
        return asyncio.run_coroutine_threadsafe(coro, _service_loop).result()
    except VFSError as exc:
        raise DAVError(exc.status_code, str(exc)) from exc


OS_METADATA_FILES = {".DS_Store", ".localized", "Thumbs.db", "desktop.ini", ".Spotlight-V100", ".Trashes", ".fseventsd"}


WEBDAV_BLOCK_SIZE = 1024 * 1024


def is_os_metadata_file(name):
    return name.startswith("._") or name in OS_METADATA_FILES


async def _next_piece(stream):
    return await anext(stream, None)  # None marks the end; a sentinel crosses threads safely.


async def _close_stream(stream):
    await stream.aclose()


class ChunkReader(io.RawIOBase):
    """Seekable bounded-memory reader used by WsgiDAV's range support."""
    def __init__(self, node, service, lease_id):
        self.service = service
        self.lease_id = lease_id
        self.size = node.size
        self.chunks = run_async(service.verify_file(node))
        self.key = service.crypto.unwrap_file_key(node.encrypted_cek, node.cek_iv) if node.encrypted_cek is not None else None
        self.position = 0
        self.cached_index, self.cached_data = None, None
        # Format-2 chunks: one open segment stream per reader, resumed by sequential reads.
        self.window = None  # (chunk index, plaintext offset of window[3], stream, buffer)
        self.offsets = []
        offset = 0
        for chunk in self.chunks:
            self.offsets.append(offset)
            offset += chunk.plaintext_size

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=io.SEEK_SET):
        if self.closed or whence not in (io.SEEK_SET, io.SEEK_CUR, io.SEEK_END):
            raise ValueError("Closed reader or invalid seek mode")
        target = offset if whence == io.SEEK_SET else self.position + offset if whence == io.SEEK_CUR else self.size + offset
        if target < 0:
            raise ValueError("Negative seek")
        self.position = target
        return target

    def read(self, size=-1):
        if self.closed:
            raise ValueError("Reader closed")
        end = self.size if size < 0 else min(self.size, self.position + size)
        pieces = []
        # Jump straight to the chunk holding the current position.
        index = max(0, bisect.bisect_right(self.offsets, self.position) - 1)
        while self.position < end and index < len(self.chunks):
            chunk, offset = self.chunks[index], self.offsets[index]
            lo, hi = self.position - offset, min(end - offset, chunk.plaintext_size)
            if (chunk.format_version or 1) == 2:
                pieces.append(self._read_segmented(index, chunk, lo, hi))
            else:
                if self.cached_index != index:
                    self.cached_data = None  # Drop the previous chunk before fetching the next.
                    self.cached_data = run_async(self.service.read_chunk(chunk, self.key))
                    self.cached_index = index
                pieces.append(memoryview(self.cached_data)[lo:hi])
            self.position = offset + hi
            index += 1
        if len(pieces) == 1:
            return bytes(pieces[0])
        return b"".join(pieces)

    def _read_segmented(self, index, chunk, lo, hi):
        """Bytes lo..hi-1 of a format-2 chunk without decoding it whole."""
        output = bytearray()
        while lo < hi:
            if self.window and self.window[0] == index and self.window[1] <= lo < self.window[1] + len(self.window[3]):
                _, start, _, buffer = self.window
                taken = buffer[lo - start:hi - start]
                output.extend(taken)
                lo += len(taken)
                continue
            if not (self.window and self.window[0] == index and self.window[1] + len(self.window[3]) == lo):
                self._close_window()
                stream = self.service.iter_range(chunk, self.key, lo, chunk.plaintext_size - 1)
                self.window = (index, lo, stream, b"")
            _, start, stream, buffer = self.window
            piece = run_async(_next_piece(stream))
            if piece is None:
                self._close_window()
                break
            self.window = (index, start + len(buffer), stream, piece)
        return bytes(output)

    def _close_window(self):
        if self.window:
            stream, self.window = self.window[2], None
            run_async(_close_stream(stream))

    def readinto(self, buffer):
        data = self.read(len(buffer))
        buffer[:len(data)] = data
        return len(data)

    def close(self):
        if not self.closed:
            self._close_window()
            run_async(self.service.close_read(self.lease_id))
        self.cached_data = None
        super().close()


class WebDAVUploadBuffer:
    def __init__(self, path, provider, content_type=None, expected=None):
        self.path, self.provider = path, provider
        self.expected = expected
        self.node = None
        self.content_type = content_type or "application/octet-stream"
        self.spool = tempfile.SpooledTemporaryFile(max_size=10*1024*1024, mode="w+b")
        self.closed = False
        self.node_id = None

    def write(self, data):
        return self.spool.write(data)

    def flush(self):
        return self.spool.flush()

    def abort(self):
        self.closed = True
        self.spool.close()

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.spool.seek(0)
        parent, name = public_path(self.path).rsplit("/", 1)
        try:
            if not is_os_metadata_file(name):
                node = run_async(self.provider.service().upload(AsyncReader(self.spool), parent or "/", name, self.content_type, expected=self.expected))
                self.node_id, self.node = node.id, node
        finally:
            self.spool.close()


class ResourceMetadata:
    def node(self):
        if getattr(self, "snapshot", None) is not None:
            return self.snapshot
        async def lookup():
            async with async_session_factory() as session:
                return await self.provider.vfs.get_node_by_id(session, self.node_id) if self.node_id is not None else None
        return run_async(lookup())

    def get_display_name(self):
        return self.path.rstrip("/").rsplit("/", 1)[-1] or "/"

    def get_last_modified(self):
        node = self.node()
        return node.updated_at.replace(tzinfo=timezone.utc).timestamp() if node else time.time()

    def get_creation_date(self):
        node = self.node()
        return node.created_at.replace(tzinfo=timezone.utc).timestamp() if node else time.time()

    def set_last_modified(self, dest_path, time_stamp, *, dry_run):
        if not dry_run:
            async def save():
                async with async_session_factory() as session:
                    node = await self.provider.vfs.get_node_by_id(session, self.node_id)
                    if node:
                        node.updated_at = datetime.fromtimestamp(time_stamp, tz=timezone.utc)
                        await session.commit()
            run_async(save())
        return True

    def delete(self):
        async def remove():
            async with async_session_factory() as session:
                await self.provider.vfs.delete_node(session, self.node_id, permanent=True)
        run_async(remove())

    def handle_move(self, dest_path):
        async def move():
            parent_path, name = public_path(dest_path).rsplit("/", 1)
            async with async_session_factory() as session:
                parent = await self.provider.vfs.get_node_by_path(session, parent_path or "/")
                await self.provider.vfs.require_directory(session, parent)
                await self.provider.vfs.relocate(session, self.node_id, parent.id, name, overwrite=True)
            return True
        return run_async(move())

    def handle_copy(self, dest_path, *, depth_infinity):
        async def copy():
            dest_path_clean = public_path(dest_path)
            parent_path, name = dest_path_clean.rsplit("/", 1)
            async with async_session_factory() as session:
                # Serialize against namespace deletion and concurrent publication.
                await session.execute(update(FileNode).where(FileNode.id == self.node_id).values(revision=FileNode.revision))
                source = await self.provider.vfs.get_node_by_id(session, self.node_id)
                if not source or source.is_trash:
                    raise VFSError("Source not found", 404)
                parent = await self.provider.vfs.get_node_by_path(session, parent_path or "/")
                await self.provider.vfs.require_directory(session, parent)
                nodes = await self.provider.vfs.subtree(session, source)
                if parent.id in {n.id for n in nodes} or dest_path_clean == source.path:
                    raise VFSError("Cannot copy an item onto itself or its descendants", 403)
                dest = await self.provider.vfs.get_node_by_path(session, dest_path_clean)
                if dest:
                    dest_nodes = await self.provider.vfs.subtree(session, dest)
                    if source.id in {n.id for n in dest_nodes}:
                        raise VFSError("Cannot overwrite an ancestor", 403)
                    await self.provider.vfs.queue_cleanup(session, [c for n in dest_nodes for c in n.chunks])
                    for n in reversed(dest_nodes):
                        await session.execute(delete(FileChunk).where(FileChunk.node_id == n.id))
                        await session.execute(delete(FileNode).where(FileNode.id == n.id))
                mapping = {}
                for n in nodes:
                    if n.is_trash or (n.id != source.id and not depth_infinity):
                        continue
                    clone = FileNode(id=await allocate_node_id(session), parent_id=parent.id if n.id == source.id else mapping[n.parent_id],
                        name=name if n.id == source.id else n.name,
                        path=public_path(dest_path_clean + n.path[len(source.path):]), is_directory=n.is_directory,
                        size=n.size, mime_type=n.mime_type, sha256_hash=n.sha256_hash,
                        encrypted_cek=n.encrypted_cek, cek_iv=n.cek_iv, chunks_count=len(n.chunks))
                    session.add(clone)
                    await session.flush()
                    mapping[n.id] = clone.id
                    for c in n.chunks:
                        session.add(FileChunk(node_id=clone.id, chunk_index=c.chunk_index, tg_file_id=c.tg_file_id,
                            tg_message_id=c.tg_message_id, plaintext_size=c.plaintext_size, encrypted_size=c.encrypted_size,
                            iv=c.iv, tag=c.tag, sha256_hash=c.sha256_hash, format_version=c.format_version))
                await session.commit()
            return True
        return run_async(copy())

    def copy_move_single(self, dest_path, *, is_move):
        return self.handle_move(dest_path) if is_move else self.handle_copy(dest_path, depth_infinity=False)


class TelegramDAVFile(ResourceMetadata, DAVNonCollection):
    def __init__(self, path, environ, node_id, provider, snapshot=None):
        super().__init__(path, environ)
        self.node_id, self.provider = node_id, provider
        self.snapshot = snapshot
        self.buffer = None

    def get_content_length(self):
        node = self.node()
        return node.size if node else 0

    def get_content_type(self):
        node = self.node()
        return node.mime_type if node else "application/octet-stream"

    def support_etag(self):
        return True

    def get_etag(self):
        node = self.node()
        return f"{self.node_id}-{node.revision}-{node.sha256_hash or node.size}" if node else "pending"

    def support_ranges(self):
        return True

    def get_content(self):
        node = self.node()
        if not node or node.is_trash:
            raise DAVError(404)
        service = self.provider.service()
        node, lease_id = run_async(service.open_read(self.node_id, expected_revision=node.revision))
        try:
            return ChunkReader(node, service, lease_id)
        except BaseException:
            run_async(service.close_read(lease_id))
            raise

    def begin_write(self, *, content_type=None):
        node = self.node()
        expected = (node.id, node.revision) if node else (None, None)
        self.buffer = WebDAVUploadBuffer(self.path, self.provider, content_type, expected)
        return self.buffer

    def end_write(self, *, with_errors):
        if self.buffer:
            if with_errors:
                self.buffer.abort()
            else:
                self.node_id, self.snapshot = self.buffer.node_id, self.buffer.node


class VirtualMetadataDAVFile(TelegramDAVFile):
    def __init__(self, path, environ, provider):
        super().__init__(path, environ, None, provider)

    def get_content(self):
        return io.BytesIO(b"")

    def delete(self):
        pass

    def handle_copy(self, dest_path, *, depth_infinity):
        return True

    def handle_move(self, dest_path):
        return True


class TelegramDAVCollection(ResourceMetadata, DAVCollection):
    def __init__(self, path, environ, node_id, provider):
        super().__init__(path, environ)
        self.node_id, self.provider = node_id, provider

    def get_member_names(self):
        async def members():
            async with async_session_factory() as session:
                nodes = await self.provider.vfs.list_directory(session, parent_id=self.node_id)
                return [n.name for n in nodes if not is_os_metadata_file(n.name)]
        return run_async(members())

    def get_member(self, name):
        return self.provider.get_resource_inst(normalize_path(f"{self.path}/{name}"), self.environ)

    def create_collection(self, name):
        async def mkdir():
            async with async_session_factory() as session:
                await self.provider.vfs.create_directory(session, f"{self.path}/{name}")
        run_async(mkdir())
        return self.get_member(name)

    def create_empty_resource(self, name):
        path = public_path(f"{self.path}/{name}")
        return VirtualMetadataDAVFile(path, self.environ, self.provider) if is_os_metadata_file(name) else TelegramDAVFile(path, self.environ, None, self.provider)

    def support_recursive_delete(self):
        return True

    def support_recursive_move(self, dest_path):
        return True


class TelegramDAVProvider(DAVProvider):
    def __init__(self):
        super().__init__()
        self.crypto = get_crypto_engine()
        self.vfs = VirtualFileSystem(self.crypto)
        self.tg_client = TelegramStorageClient()
        self.cache_mgr = ChunkCacheManager()
        _providers.append(self)

    def service(self):
        return UploadService(self.crypto, self.tg_client, self.cache_mgr, async_session_factory)

    def get_resource_inst(self, path, environ):
        try:
            clean = public_path(path)
        except VFSError as exc:
            raise DAVError(exc.status_code, str(exc)) from exc
        if is_os_metadata_file(clean.rsplit("/", 1)[-1]):
            return VirtualMetadataDAVFile(clean, environ, self)
        async def lookup():
            async with async_session_factory() as session:
                return await self.vfs.get_node_by_path(session, clean)
        node = run_async(lookup())
        if not node or node.is_trash:
            return None
        return TelegramDAVCollection(clean, environ, node.id, self) if node.is_directory else TelegramDAVFile(clean, environ, node.id, self, node)


async def close_providers():
    for provider in _providers:
        await provider.tg_client.close()


_webdav_server_instance = None


def get_webdav_app(mount_path=None):
    users = {settings.WEBDAV_USERNAME: {"password": settings.WEBDAV_PASSWORD, "roles": ["editor", "admin", "*"]}}
    # WsgiDAV reads 8 KiB blocks by default; each block crosses the WSGI thread bridge,
    # which made GETs ~7x costlier in CPU than the REST path. 1 MiB matches REST pieces.
    config = {"provider_mapping": {"/": TelegramDAVProvider()}, "simple_dc": {"user_mapping": {"/": users, "*": users}},
              "verbose": 1, "block_size": WEBDAV_BLOCK_SIZE}
    if mount_path:
        config["mount_path"] = mount_path
    return WsgiDAVApp(config)


def start_webdav_server(host="127.0.0.1", port=8081):
    global _webdav_server_instance
    server = wsgi.Server((host, port), get_webdav_app())
    server.shutdown_timeout = 1
    _webdav_server_instance = server
    try:
        server.start()
    finally:
        _webdav_server_instance = None


def stop_webdav_server():
    if _webdav_server_instance:
        _webdav_server_instance.stop()
