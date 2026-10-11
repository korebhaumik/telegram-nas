"""Atomic disk cache. Cache loss must never imply loss of remote data."""
import asyncio
import hashlib
import logging
import os
import tempfile
import threading
from pathlib import Path
from config import settings

logger = logging.getLogger(__name__)
_LOCK = threading.RLock()


class ChunkCacheManager:
    def __init__(self, cache_dir=None, max_size_bytes=None):
        self.cache_dir = Path(cache_dir or settings.resolved_cache_dir)
        self.chunks_dir = self.cache_dir / "chunks"
        self.thumbs_dir = self.cache_dir / "thumbnails"
        self.chunks_dir.mkdir(parents=True, exist_ok=True)
        self.thumbs_dir.mkdir(parents=True, exist_ok=True)
        self.max_size_bytes = max_size_bytes if max_size_bytes is not None else settings.MAX_CACHE_SIZE_GB * 1024 ** 3

    def _get_chunk_path(self, identifier):
        value = str(identifier)
        safe = value if value and all(c.isalnum() or c in "._-" for c in value) else hashlib.sha256(value.encode()).hexdigest()
        return self.chunks_dir / f"{safe}.chunk"

    async def has_chunk(self, identifier):
        return self._get_chunk_path(identifier).is_file()

    async def get_chunk(self, identifier):
        def read():
            with _LOCK:
                path = self._get_chunk_path(identifier)
                try:
                    data = path.read_bytes()
                except OSError:
                    return None
                try:
                    os.utime(path, None)
                except OSError:
                    pass  # A read-only legacy cache can still be the only good copy.
                return data
        return await asyncio.to_thread(read)

    async def put_chunk(self, identifier, data):
        def write():
            with _LOCK:
                self.chunks_dir.mkdir(parents=True, exist_ok=True)
                fd, temp = tempfile.mkstemp(dir=self.chunks_dir, prefix=".pending-")
                try:
                    with os.fdopen(fd, "wb") as output:
                        output.write(data)
                    os.replace(temp, self._get_chunk_path(identifier))
                    self._prune()
                finally:
                    Path(temp).unlink(missing_ok=True)
        try:
            await asyncio.to_thread(write)
        except OSError as exc:
            logger.warning("Cache write failed (remote data remains authoritative): %s", exc)

    async def remove_chunk(self, identifier):
        def remove():
            with _LOCK:
                self._get_chunk_path(identifier).unlink(missing_ok=True)
        try:
            await asyncio.to_thread(remove)
        except OSError:
            logger.warning("Cache entry could not be removed; reads will still refetch corrupt data")

    def _entries(self):
        for path in self.chunks_dir.glob("*.chunk"):
            try:
                yield path, path.stat()
            except FileNotFoundError:
                continue

    def _prune(self):
        entries = list(self._entries())
        total = sum(stat.st_size for _, stat in entries)
        if total > self.max_size_bytes:
            for path, stat in sorted(entries, key=lambda entry: entry[1].st_atime):
                if stat.st_size > 20_000_000 and settings.TELEGRAM_API_BASE_URL.rstrip("/") == "https://api.telegram.org":
                    continue  # Preserve legacy data until it can be safely rechunked.
                path.unlink(missing_ok=True)
                total -= stat.st_size
                if total <= self.max_size_bytes * 0.8:
                    break

    async def prune_if_exceeded(self):
        def prune():
            with _LOCK:
                self._prune()
        await asyncio.to_thread(prune)

    def get_stats(self):
        with _LOCK:
            entries = list(self._entries())
            return {"cached_chunks_count": len(entries), "cached_bytes": sum(s.st_size for _, s in entries), "max_cache_bytes": self.max_size_bytes,
                    "protected_legacy_chunks": sum(s.st_size > 20_000_000 for _, s in entries)}

    def clear(self):
        with _LOCK:
            for path, stat in self._entries():
                if stat.st_size <= 20_000_000 or settings.TELEGRAM_API_BASE_URL.rstrip("/") != "https://api.telegram.org":
                    path.unlink(missing_ok=True)
