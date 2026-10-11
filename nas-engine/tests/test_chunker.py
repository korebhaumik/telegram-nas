import io
import os
import hashlib
from core.crypto import CryptoEngine
from core.chunker import FileChunker


def test_chunking_and_reassembly():
    engine = CryptoEngine("test_password_for_chunker")
    # Use smaller 64KB chunk size for fast unit testing
    chunk_size = 64 * 1024
    chunker = FileChunker(engine, chunk_size_bytes=chunk_size)

    # 150KB random payload (will produce 3 chunks: 64KB, 64KB, 22KB)
    original_data = os.urandom(150 * 1024)
    original_hash = hashlib.sha256(original_data).hexdigest()

    stream = io.BytesIO(original_data)
    chunks = list(chunker.chunk_stream(stream))

    assert len(chunks) == 3
    assert chunks[0].plaintext_size == 64 * 1024
    assert chunks[1].plaintext_size == 64 * 1024
    assert chunks[2].plaintext_size == 22 * 1024

    # Reassemble and decrypt
    reassembled = bytearray()
    for c in chunks:
        decrypted_chunk = engine.decrypt_chunk(c.encrypted_data, c.iv)
        reassembled.extend(decrypted_chunk)

    assert bytes(reassembled) == original_data
    assert hashlib.sha256(bytes(reassembled)).hexdigest() == original_hash


def test_range_chunk_calculation():
    engine = CryptoEngine("test_pass")
    chunk_size = 1000  # 1000 bytes per chunk
    chunker = FileChunker(engine, chunk_size_bytes=chunk_size)

    total_size = 3500  # 4 chunks: [0..999], [1000..1999], [2000..2999], [3000..3499]

    # Request range 500-2500
    ranges = chunker.calculate_range_chunks(total_size, 500, 2500)
    assert len(ranges) == 3
    # Chunk 0: slice 500..999
    assert ranges[0] == (0, 500, 999)
    # Chunk 1: slice 0..999
    assert ranges[1] == (1, 0, 999)
    # Chunk 2: slice 0..500
    assert ranges[2] == (2, 0, 500)


async def test_async_chunk_stream_and_overall_hash():
    engine = CryptoEngine("test_async_pass")
    chunk_size = 32 * 1024
    chunker = FileChunker(engine, chunk_size_bytes=chunk_size)

    test_data = os.urandom(100 * 1024)
    expected_hash = hashlib.sha256(test_data).hexdigest()

    class AsyncMockStream:
        def __init__(self, data: bytes):
            self._io = io.BytesIO(data)

        async def read(self, n: int = -1) -> bytes:
            return self._io.read(n)

    stream = AsyncMockStream(test_data)
    chunks = []
    async for c in chunker.chunk_async_stream(stream):
        chunks.append(c)

    assert len(chunks) == 4  # 32k, 32k, 32k, 4k
    assert chunker.last_async_overall_hash == expected_hash

    reassembled = bytearray()
    for c in chunks:
        reassembled.extend(engine.decrypt_chunk(c.encrypted_data, c.iv))
    assert bytes(reassembled) == test_data


def test_calculate_range_from_chunk_records():
    """Test that seeking works dynamically even if chunk sizes vary or .env CHUNK_SIZE_MB changes."""
    from types import SimpleNamespace

    chunks = [
        SimpleNamespace(chunk_index=0, plaintext_size=1000),
        SimpleNamespace(chunk_index=1, plaintext_size=1000),
        SimpleNamespace(chunk_index=2, plaintext_size=1000),
        SimpleNamespace(chunk_index=3, plaintext_size=500),
    ]

    # Seek bytes 1500 to 2500 (falls in chunk 1 and chunk 2)
    ranges = FileChunker.calculate_range_from_chunk_records(chunks, 1500, 2500)
    assert len(ranges) == 2

    chunk_ref0, s0, e0 = ranges[0]
    assert chunk_ref0.chunk_index == 1
    assert s0 == 500
    assert e0 == 999

    chunk_ref1, s1, e1 = ranges[1]
    assert chunk_ref1.chunk_index == 2
    assert s1 == 0
    assert e1 == 500


def test_configurable_chunk_size_and_cache_default():
    from config import settings, Settings

    # Default MAX_CACHE_SIZE_GB must be 5
    assert settings.MAX_CACHE_SIZE_GB == 5

    # Configurable chunk size
    custom_settings = Settings(CHUNK_SIZE_MB=15)
    assert custom_settings.chunk_size_bytes == 15 * 1024 * 1024

    # Hosted getFile download limit, not merely the upload limit.
    over_limit = Settings(CHUNK_SIZE_MB=80)
    assert over_limit.chunk_size_bytes == 19 * 1024 * 1024

    # Clamping: min 1MB
    under_limit = Settings(CHUNK_SIZE_MB=0)
    assert under_limit.chunk_size_bytes == 1 * 1024 * 1024
