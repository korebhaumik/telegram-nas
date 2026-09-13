import hashlib
import io
from dataclasses import dataclass
from typing import AsyncGenerator, Generator, BinaryIO, Optional, Tuple, List
from core.crypto import CryptoEngine


@dataclass
class PreparedChunk:
    chunk_index: int
    plaintext_size: int
    encrypted_size: int
    iv: bytes
    tag: bytes
    encrypted_data: bytes
    sha256_hash: str


class FileChunker:
    """
    Handles chunking of files and byte streams with live encryption.
    """

    def __init__(self, crypto_engine: CryptoEngine, chunk_size_bytes: int = 30 * 1024 * 1024):
        self.crypto_engine = crypto_engine
        self.chunk_size_bytes = chunk_size_bytes

    def chunk_stream(
        self, stream: BinaryIO, file_key: Optional[bytes] = None
    ) -> Generator[PreparedChunk, None, str]:
        """
        Reads from a binary stream, encrypts chunks of chunk_size_bytes,
        and yields PreparedChunk objects. Returns the overall plaintext SHA-256 hash.
        """
        overall_hasher = hashlib.sha256()
        chunk_idx = 0

        while True:
            raw_chunk = stream.read(self.chunk_size_bytes)
            if not raw_chunk:
                break

            overall_hasher.update(raw_chunk)
            chunk_hasher = hashlib.sha256(raw_chunk)
            encrypted_payload, iv, tag = self.crypto_engine.encrypt_chunk(raw_chunk, key=file_key)

            yield PreparedChunk(
                chunk_index=chunk_idx,
                plaintext_size=len(raw_chunk),
                encrypted_size=len(encrypted_payload),
                iv=iv,
                tag=tag,
                encrypted_data=encrypted_payload,
                sha256_hash=chunk_hasher.hexdigest(),
            )
            chunk_idx += 1

        return overall_hasher.hexdigest()

    async def chunk_async_stream(
        self, stream, file_key: Optional[bytes] = None
    ) -> AsyncGenerator[PreparedChunk, None]:
        """
        Asynchronously reads chunks from an async stream (e.g. FastAPI UploadFile.read)
        and yields PreparedChunk objects.
        """
        chunk_idx = 0
        while True:
            raw_chunk = await stream.read(self.chunk_size_bytes)
            if not raw_chunk:
                break

            chunk_hasher = hashlib.sha256(raw_chunk)
            encrypted_payload, iv, tag = self.crypto_engine.encrypt_chunk(raw_chunk, key=file_key)

            yield PreparedChunk(
                chunk_index=chunk_idx,
                plaintext_size=len(raw_chunk),
                encrypted_size=len(encrypted_payload),
                iv=iv,
                tag=tag,
                encrypted_data=encrypted_payload,
                sha256_hash=chunk_hasher.hexdigest(),
            )
            chunk_idx += 1

    def calculate_range_chunks(
        self, file_total_size: int, start_byte: int, end_byte: int
    ) -> List[Tuple[int, int, int]]:
        """
        Calculates which chunks are needed to satisfy an HTTP Range [start_byte, end_byte].
        Returns list of (chunk_index, slice_start_within_chunk, slice_end_within_chunk).
        """
        if start_byte < 0 or end_byte >= file_total_size or start_byte > end_byte:
            raise ValueError(f"Invalid byte range: {start_byte}-{end_byte} for size {file_total_size}")

        results = []
        first_chunk_idx = start_byte // self.chunk_size_bytes
        last_chunk_idx = end_byte // self.chunk_size_bytes

        for idx in range(first_chunk_idx, last_chunk_idx + 1):
            chunk_offset = idx * self.chunk_size_bytes
            # Calculate range within this chunk
            c_start = max(0, start_byte - chunk_offset)
            c_end = min(self.chunk_size_bytes - 1, end_byte - chunk_offset)
            results.append((idx, c_start, c_end))

        return results
