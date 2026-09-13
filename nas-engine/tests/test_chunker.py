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
