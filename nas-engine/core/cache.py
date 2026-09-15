import os
import shutil
from pathlib import Path
from typing import Optional
import aiofiles
import aiofiles.os
from config import settings


class ChunkCacheManager:
    """
    Manages local on-disk LRU caching of decrypted and raw chunks
    to avoid repeatedly fetching from Telegram during active streaming.
    """

    def __init__(self, cache_dir: Optional[Path] = None, max_size_bytes: Optional[int] = None):
        self.cache_dir = cache_dir or settings.resolved_cache_dir
        self.chunks_dir = self.cache_dir / "chunks"
        self.thumbs_dir = self.cache_dir / "thumbnails"
        self.chunks_dir.mkdir(parents=True, exist_ok=True)
        self.thumbs_dir.mkdir(parents=True, exist_ok=True)
        self.max_size_bytes = max_size_bytes or (settings.MAX_CACHE_SIZE_GB * 1024 * 1024 * 1024)

    def _get_chunk_path(self, chunk_identifier: str) -> Path:
        # Sanitize identifier to safe filename
        safe_name = "".join(c for c in str(chunk_identifier) if c.isalnum() or c in "._-")
        return self.chunks_dir / f"{safe_name}.chunk"

    async def has_chunk(self, chunk_identifier: str) -> bool:
        chunk_path = self._get_chunk_path(chunk_identifier)
        return chunk_path.exists()

    async def get_chunk(self, chunk_identifier: str) -> Optional[bytes]:
        chunk_path = self._get_chunk_path(chunk_identifier)
        if not chunk_path.exists():
            return None

        # Update access time for LRU tracking
        try:
            os.utime(chunk_path, None)
            async with aiofiles.open(chunk_path, "rb") as f:
                return await f.read()
        except Exception:
            return None

    async def put_chunk(self, chunk_identifier: str, data: bytes):
        chunk_path = self._get_chunk_path(chunk_identifier)
        try:
            async with aiofiles.open(chunk_path, "wb") as f:
                await f.write(data)
            await self.prune_if_exceeded()
        except Exception:
            pass

    async def remove_chunk(self, chunk_identifier: str):
        """Removes a chunk from the disk cache."""
        chunk_path = self._get_chunk_path(chunk_identifier)
        try:
            if chunk_path.exists():
                chunk_path.unlink(missing_ok=True)
        except Exception:
            pass

    async def prune_if_exceeded(self):
        """Prunes oldest accessed files if total cache size exceeds max_size_bytes."""
        total_size = 0
        file_entries = []

        try:
            for entry in self.chunks_dir.iterdir():
                if entry.is_file():
                    stat = entry.stat()
                    total_size += stat.st_size
                    file_entries.append((stat.st_atime, entry, stat.st_size))

            if total_size <= self.max_size_bytes:
                return

            # Sort by access time ascending (oldest first)
            file_entries.sort(key=lambda x: x[0])

            for _, path, size in file_entries:
                try:
                    path.unlink(missing_ok=True)
                    total_size -= size
                    if total_size <= (self.max_size_bytes * 0.8):  # Prune to 80% watermark
                        break
                except Exception:
                    pass
        except Exception:
            pass

    def get_stats(self) -> dict:
        total_size = 0
        total_files = 0
        for entry in self.chunks_dir.iterdir():
            if entry.is_file():
                total_files += 1
                total_size += entry.stat().st_size

        return {
            "cached_chunks_count": total_files,
            "cached_bytes": total_size,
            "max_cache_bytes": self.max_size_bytes,
        }

    def clear(self):
        shutil.rmtree(self.chunks_dir, ignore_errors=True)
        self.chunks_dir.mkdir(parents=True, exist_ok=True)
