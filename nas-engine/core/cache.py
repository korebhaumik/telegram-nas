"""Atomic disk cache. Cache loss must never imply loss of remote data."""
import asyncio
import hashlib
import logging
import os
import tempfile
import threading
import time
from pathlib import Path
from config import settings

logger = logging.getLogger(__name__)
LEGACY_CHUNK_BYTES = 20_000_000


class _Index:
    """Sizes and last-use times of one cache directory's chunks.

    Shared by every manager on that directory, so the bot, uploads and WebDAV
    agree on the total. The lock covers only this bookkeeping; file reads and
    writes happen outside it. Built with one directory scan on first use.
    """
    def __init__(self, chunks_dir):
        self.lock = threading.Lock()
        self.entries = {}  # name -> [size, last_used]
        self.total = 0
        self.chunks_dir = chunks_dir
        self.loaded = False

    def ensure_loaded(self):
        if self.loaded:
            return
        with self.lock:
            if self.loaded:
                return
            for path in self.chunks_dir.glob("*.chunk"):
                try:
                    stat = path.stat()
                except FileNotFoundError:
                    continue
                self.entries[path.name] = [stat.st_size, stat.st_atime]
                self.total += stat.st_size
            self.loaded = True

    def set(self, name, size):
        with self.lock:
            old = self.entries.get(name)
            self.total += size - (old[0] if old else 0)
            self.entries[name] = [size, time.time()]

    def touch(self, name, size):
        with self.lock:
            entry = self.entries.get(name)
            if entry:
                entry[1] = time.time()
            else:
                self.entries[name] = [size, time.time()]
                self.total += size

    def discard(self, name):
        with self.lock:
            entry = self.entries.pop(name, None)
            if entry:
                self.total -= entry[0]


_indexes = {}
_indexes_lock = threading.Lock()


def _index_for(chunks_dir):
    key = str(chunks_dir.resolve())
    with _indexes_lock:
        index = _indexes.get(key)
        if index is None:
            index = _indexes[key] = _Index(chunks_dir)
        return index


def _protect_legacy():
    return settings.TELEGRAM_API_BASE_URL.rstrip("/") == "https://api.telegram.org"


class ChunkCacheManager:
    def __init__(self, cache_dir=None, max_size_bytes=None):
        self.cache_dir = Path(cache_dir or settings.resolved_cache_dir)
        self.chunks_dir = self.cache_dir / "chunks"
        self.thumbs_dir = self.cache_dir / "thumbnails"
        self.chunks_dir.mkdir(parents=True, exist_ok=True)
        self.thumbs_dir.mkdir(parents=True, exist_ok=True)
        self.max_size_bytes = max_size_bytes if max_size_bytes is not None else settings.MAX_CACHE_SIZE_GB * 1024 ** 3
        self._index = _index_for(self.chunks_dir)

    def _get_chunk_path(self, identifier):
        value = str(identifier)
        safe = value if value and all(c.isalnum() or c in "._-" for c in value) else hashlib.sha256(value.encode()).hexdigest()
        return self.chunks_dir / f"{safe}.chunk"

    async def has_chunk(self, identifier):
        return self._get_chunk_path(identifier).is_file()

    async def get_chunk(self, identifier):
        def read():
            # No lock: writers publish with os.replace, so a read sees a whole old
            # or new file; a concurrently pruned file just reads as a miss.
            path = self._get_chunk_path(identifier)
            try:
                data = path.read_bytes()
            except OSError:
                self._index.discard(path.name)
                return None
            try:
                os.utime(path, None)
            except OSError:
                pass  # A read-only legacy cache can still be the only good copy.
            self._index.ensure_loaded()
            self._index.touch(path.name, len(data))
            return data
        return await asyncio.to_thread(read)

    async def put_chunk(self, identifier, data):
        def write():
            self._index.ensure_loaded()
            self.chunks_dir.mkdir(parents=True, exist_ok=True)
            path = self._get_chunk_path(identifier)
            fd, temp = tempfile.mkstemp(dir=self.chunks_dir, prefix=".pending-")
            try:
                with os.fdopen(fd, "wb") as output:
                    output.write(data)
                os.replace(temp, path)
            finally:
                Path(temp).unlink(missing_ok=True)
            self._index.set(path.name, len(data))
            if self._index.total > self.max_size_bytes:
                self._prune()
        try:
            await asyncio.to_thread(write)
        except OSError as exc:
            logger.warning("Cache write failed (remote data remains authoritative): %s", exc)

    async def read_range(self, identifier, start, length):
        """Reads part of a cached chunk without loading the rest; None if absent."""
        def read():
            path = self._get_chunk_path(identifier)
            try:
                with open(path, "rb") as source:
                    size = os.fstat(source.fileno()).st_size
                    source.seek(start)
                    data = source.read(length)
            except OSError:
                self._index.discard(path.name)
                return None
            try:
                os.utime(path, None)
            except OSError:
                pass
            self._index.ensure_loaded()
            self._index.touch(path.name, size)
            return data
        return await asyncio.to_thread(read)

    def begin_put(self, identifier):
        """Writes a chunk incrementally; it only becomes visible on commit()."""
        return PendingChunk(self, identifier)

    async def remove_chunk(self, identifier):
        def remove():
            path = self._get_chunk_path(identifier)
            path.unlink(missing_ok=True)
            self._index.discard(path.name)
        try:
            await asyncio.to_thread(remove)
        except OSError:
            logger.warning("Cache entry could not be removed; reads will still refetch corrupt data")

    def _prune(self):
        """Evict least recently used chunks down to 80% of the limit (index only, no stats)."""
        index = self._index
        index.ensure_loaded()
        with index.lock:
            if index.total <= self.max_size_bytes:
                return
            protect = _protect_legacy()
            for name, (size, _) in sorted(index.entries.items(), key=lambda item: item[1][1]):
                if size > LEGACY_CHUNK_BYTES and protect:
                    continue  # Preserve legacy data until it can be safely rechunked.
                try:
                    (self.chunks_dir / name).unlink(missing_ok=True)
                except OSError:
                    continue
                del index.entries[name]
                index.total -= size
                if index.total <= self.max_size_bytes * 0.8:
                    break

    async def prune_if_exceeded(self):
        await asyncio.to_thread(self._prune)

    def get_stats(self):
        index = self._index
        index.ensure_loaded()
        with index.lock:
            sizes = [size for size, _ in index.entries.values()]
        return {"cached_chunks_count": len(sizes), "cached_bytes": sum(sizes), "max_cache_bytes": self.max_size_bytes,
                "protected_legacy_chunks": sum(size > LEGACY_CHUNK_BYTES for size in sizes)}

    def clear(self):
        index = self._index
        index.ensure_loaded()
        protect = _protect_legacy()
        with index.lock:
            for name, (size, _) in list(index.entries.items()):
                if size <= LEGACY_CHUNK_BYTES or not protect:
                    (self.chunks_dir / name).unlink(missing_ok=True)
                    del index.entries[name]
                    index.total -= size


class PendingChunk:
    """A cache entry filled while streaming, so a cold read never holds a whole chunk."""
    def __init__(self, manager, identifier):
        self.manager, self.identifier = manager, identifier
        self.file = self.temp = None
        self.failed = False
        self.size = 0

    async def write(self, data):
        def append():
            if self.file is None:
                self.manager.chunks_dir.mkdir(parents=True, exist_ok=True)
                fd, self.temp = tempfile.mkstemp(dir=self.manager.chunks_dir, prefix=".pending-")
                self.file = os.fdopen(fd, "wb")
            self.file.write(data)
            self.size += len(data)
        if self.failed:
            return
        try:
            await asyncio.to_thread(append)
        except OSError as exc:
            logger.warning("Cache write failed (remote data remains authoritative): %s", exc)
            self.failed = True
            await self.discard()

    async def commit(self):
        def finish():
            manager = self.manager
            manager._index.ensure_loaded()
            self.file.close()
            path = manager._get_chunk_path(self.identifier)
            os.replace(self.temp, path)
            manager._index.set(path.name, self.size)
            if manager._index.total > manager.max_size_bytes:
                manager._prune()
        if self.failed or self.file is None:
            return
        try:
            await asyncio.to_thread(finish)
        except OSError as exc:
            logger.warning("Cache write failed (remote data remains authoritative): %s", exc)
        finally:
            await self.discard()

    async def discard(self):
        file, temp = self.file, self.temp
        self.file = self.temp = None
        if file is None and not temp:
            return
        def drop():
            if file is not None and not file.closed:
                file.close()
            if temp:
                Path(temp).unlink(missing_ok=True)
        await asyncio.to_thread(drop)
