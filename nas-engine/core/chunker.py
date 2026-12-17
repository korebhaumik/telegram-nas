import asyncio
import hashlib
import io
from dataclasses import dataclass
from typing import AsyncGenerator, Generator, BinaryIO, Optional, Tuple, List, Any
from core.crypto import CryptoEngine
from core import segments


@dataclass
class PreparedChunk:
    chunk_index: int
    plaintext_size: int
    encrypted_size: int
    iv: bytes
    tag: bytes
    encrypted_data: bytes
    sha256_hash: str
    format_version: int = segments.FORMAT_SINGLE


class FileChunker:
    """
    Handles chunking of files and byte streams with live encryption.
    Aware of configurable chunk sizes and optimized for low-resource environments.
    """

    def __init__(self, crypto_engine: CryptoEngine, chunk_size_bytes: int = 30 * 1024 * 1024):
        self.crypto_engine = crypto_engine
        self.chunk_size_bytes = chunk_size_bytes
        self.last_async_overall_hash: Optional[str] = None

    def _seal(self, data, file_key):
        """Per-file keys get segmented chunks; plaintext vaults and master-key callers keep format 1."""
        if file_key:
            return (*segments.seal(file_key, data), segments.FORMAT_SEGMENTED)
        return (*self.crypto_engine.encrypt_chunk(data, key=file_key), segments.FORMAT_SINGLE)

    def chunk_stream(
        self, stream: BinaryIO, file_key: Optional[bytes] = None, chunk_size_bytes: Optional[int] = None
    ) -> Generator[PreparedChunk, None, str]:
        """
        Reads from a binary stream, encrypts chunks of chunk_size_bytes,
        and yields PreparedChunk objects. Returns the overall plaintext SHA-256 hash.
        """
        chunk_size = chunk_size_bytes or self.chunk_size_bytes
        overall_hasher = hashlib.sha256()
        chunk_idx = 0

        while True:
            raw_chunk = stream.read(chunk_size)
            if not raw_chunk:
                break

            overall_hasher.update(raw_chunk)
            chunk_hasher = hashlib.sha256(raw_chunk)
            encrypted_payload, iv, tag, version = self._seal(raw_chunk, file_key)

            yield PreparedChunk(
                chunk_index=chunk_idx,
                plaintext_size=len(raw_chunk),
                encrypted_size=len(encrypted_payload),
                iv=iv,
                tag=tag,
                encrypted_data=encrypted_payload,
                sha256_hash=chunk_hasher.hexdigest(),
                format_version=version,
            )
            chunk_idx += 1

        return overall_hasher.hexdigest()

    async def chunk_async_stream(
        self, stream, file_key: Optional[bytes] = None, chunk_size_bytes: Optional[int] = None
    ) -> AsyncGenerator[PreparedChunk, None]:
        """
        Asynchronously reads chunks from an async stream (e.g. FastAPI UploadFile)
        and yields PreparedChunk objects.
        Offloads encryption to a thread pool to avoid blocking the asyncio event loop on low-vCPU instances.
        """
        chunk_size = chunk_size_bytes or self.chunk_size_bytes
        overall_hasher = hashlib.sha256()
        chunk_idx = 0

        while True:
            raw_chunk = await stream.read(chunk_size)
            if not raw_chunk:
                break

            def seal(data):
                # Hashing and encryption both stay off the event loop on low-vCPU hosts.
                overall_hasher.update(data)
                return hashlib.sha256(data).hexdigest(), *self._seal(data, file_key)

            chunk_hash, encrypted_payload, iv, tag, version = await asyncio.to_thread(seal, raw_chunk)
            plaintext_size = len(raw_chunk)
            # Release the plaintext before the next read so only one copy is resident.
            del raw_chunk

            yield PreparedChunk(
                chunk_index=chunk_idx,
                plaintext_size=plaintext_size,
                encrypted_size=len(encrypted_payload),
                iv=iv,
                tag=tag,
                encrypted_data=encrypted_payload,
                sha256_hash=chunk_hash,
                format_version=version,
            )
            del encrypted_payload
            chunk_idx += 1

        self.last_async_overall_hash = overall_hasher.hexdigest()

    def calculate_range_chunks(
        self, file_total_size: int, start_byte: int, end_byte: int, chunk_size_bytes: Optional[int] = None
    ) -> List[Tuple[int, int, int]]:
        """
        Calculates which chunks are needed to satisfy an HTTP Range [start_byte, end_byte].
        Returns list of (chunk_index, slice_start_within_chunk, slice_end_within_chunk).
        """
        if start_byte < 0 or end_byte >= file_total_size or start_byte > end_byte:
            raise ValueError(f"Invalid byte range: {start_byte}-{end_byte} for size {file_total_size}")

        chunk_size = chunk_size_bytes or self.chunk_size_bytes
        results = []
        first_chunk_idx = start_byte // chunk_size
        last_chunk_idx = end_byte // chunk_size

        for idx in range(first_chunk_idx, last_chunk_idx + 1):
            chunk_offset = idx * chunk_size
            c_start = max(0, start_byte - chunk_offset)
            c_end = min(chunk_size - 1, end_byte - chunk_offset)
            results.append((idx, c_start, c_end))

        return results

    @staticmethod
    def calculate_range_from_chunk_records(
        chunks: List[Any], start_byte: int, end_byte: int
    ) -> List[Tuple[Any, int, int]]:
        """
        Dynamically calculates slice ranges from actual database chunk records using each chunk's
        own plaintext_size. This guarantees accurate byte-range seeking even if CHUNK_SIZE_MB
        in .env was modified after the file was uploaded.
        Returns list of (chunk_record, slice_start_within_chunk, slice_end_within_chunk).
        """
        results = []
        sorted_chunks = sorted(chunks, key=lambda c: c.chunk_index)
        current_offset = 0

        for chunk in sorted_chunks:
            chunk_len = chunk.plaintext_size
            chunk_start = current_offset
            chunk_end = current_offset + chunk_len - 1

            if chunk_end >= start_byte and chunk_start <= end_byte:
                slice_start = max(0, start_byte - chunk_start)
                slice_end = min(chunk_len - 1, end_byte - chunk_start)
                results.append((chunk, slice_start, slice_end))

            current_offset += chunk_len
            if current_offset > end_byte:
                break

        return results
