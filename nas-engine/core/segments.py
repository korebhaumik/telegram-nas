"""Chunk format 2: a stored chunk is a run of independently sealed 1 MiB segments.

Format 1 seals a whole chunk (up to 19 MiB) as one AES-GCM unit, so no byte can be
released before the whole chunk is downloaded and verified. Format 2 keeps one
Telegram message per chunk but seals each 1 MiB segment on its own, so a reader can
verify and release segment by segment, and a ranged read only fetches the
segments it covers.

Each segment uses the chunk's random base nonce XORed with the segment index, and
authenticates its index and a final-segment flag as associated data. A segment
moved to another position, another chunk, or another file fails to open, and so
does a chunk cut short at a segment boundary.
"""
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import secrets

FORMAT_SINGLE = 1
FORMAT_SEGMENTED = 2
SEGMENT_BYTES = 1024 * 1024
TAG_BYTES = 16
NONCE_BYTES = 12
_AAD_PREFIX = b"tgnas-chunk-v2"


def segment_count(plaintext_size):
    return max(1, -(-plaintext_size // SEGMENT_BYTES))


def encrypted_size(plaintext_size):
    return plaintext_size + TAG_BYTES * segment_count(plaintext_size)


def segment_span(index, plaintext_size):
    """Returns (plain_start, plain_length, encrypted_start, encrypted_length)."""
    plain_start = index * SEGMENT_BYTES
    plain_length = min(SEGMENT_BYTES, plaintext_size - plain_start)
    return plain_start, plain_length, plain_start + index * TAG_BYTES, plain_length + TAG_BYTES


def _nonce(base, index):
    return base[:8] + (int.from_bytes(base[8:], "big") ^ index).to_bytes(4, "big")


def _aad(index, final):
    return _AAD_PREFIX + index.to_bytes(4, "big") + (b"\x01" if final else b"\x00")


def seal(key, data):
    """Seals plaintext as format 2. Returns (payload, base_nonce, last_tag)."""
    base = secrets.token_bytes(NONCE_BYTES)
    aead = AESGCM(key)
    count = segment_count(len(data))
    payload = bytearray(encrypted_size(len(data)))  # One allocation; no regrowth copies.
    view = memoryview(data)
    for index in range(count):
        start, length, sealed_start, sealed_length = segment_span(index, len(data))
        payload[sealed_start:sealed_start + sealed_length] = aead.encrypt(
            _nonce(base, index), view[start:start + length], _aad(index, index == count - 1))
    return payload, base, bytes(payload[-TAG_BYTES:])


def open_segment(key, base, index, plaintext_size, sealed):
    """Verifies and decrypts one segment; raises cryptography's InvalidTag on tampering."""
    _, length, _, sealed_length = segment_span(index, plaintext_size)
    if len(sealed) != sealed_length:
        raise ValueError("Segment length mismatch")
    final = index == segment_count(plaintext_size) - 1
    return AESGCM(key).decrypt(_nonce(base, index), bytes(sealed), _aad(index, final))


def open_payload(key, base, plaintext_size, payload):
    """Verifies and decrypts a whole format-2 chunk."""
    if len(payload) != encrypted_size(plaintext_size):
        raise ValueError("Chunk size mismatch")
    view = memoryview(payload)
    out = bytearray()
    for index in range(segment_count(plaintext_size)):
        _, _, start, length = segment_span(index, plaintext_size)
        out += open_segment(key, base, index, plaintext_size, view[start:start + length])
    return bytes(out)
