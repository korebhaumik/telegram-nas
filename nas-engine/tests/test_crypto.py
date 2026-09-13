import pytest
from cryptography.exceptions import InvalidTag
from core.crypto import CryptoEngine


def test_key_derivation_deterministic():
    salt = b"0123456789abcdef"
    engine1 = CryptoEngine("my_secret_password", salt=salt)
    engine2 = CryptoEngine("my_secret_password", salt=salt)
    assert engine1.master_key == engine2.master_key

    # Different password produces different key
    engine3 = CryptoEngine("different_password", salt=salt)
    assert engine1.master_key != engine3.master_key


def test_encrypt_decrypt_chunk():
    engine = CryptoEngine("secure_pass_123")
    sample_data = b"Hello, this is a secret file payload stored on Telegram!"

    encrypted, iv, tag = engine.encrypt_chunk(sample_data)
    assert encrypted != sample_data

    decrypted = engine.decrypt_chunk(encrypted, iv)
    assert decrypted == sample_data


def test_tampered_chunk_fails():
    engine = CryptoEngine("secure_pass_123")
    sample_data = b"Tamper test message"

    encrypted, iv, tag = engine.encrypt_chunk(sample_data)

    # Tamper with the encrypted bytes
    tampered = bytearray(encrypted)
    tampered[0] ^= 0xFF

    with pytest.raises(InvalidTag):
        engine.decrypt_chunk(bytes(tampered), iv)


def test_per_file_key_wrapping():
    engine = CryptoEngine("master_pass")
    file_key = CryptoEngine.generate_file_key()
    assert len(file_key) == 32

    wrapped_key, iv = engine.wrap_file_key(file_key)
    assert wrapped_key != file_key

    unwrapped_key = engine.unwrap_file_key(wrapped_key, iv)
    assert unwrapped_key == file_key

    # Encrypt data using per-file key
    data = b"Encrypted with unique file key"
    encrypted, c_iv, tag = engine.encrypt_chunk(data, key=unwrapped_key)
    decrypted = engine.decrypt_chunk(encrypted, c_iv, key=unwrapped_key)
    assert decrypted == data


def test_self_contained_payload():
    engine = CryptoEngine("master_pass")
    data = b"Self contained chunk with embedded IV and tag"

    payload = engine.encrypt_payload_self_contained(data)
    assert len(payload) == len(data) + CryptoEngine.NONCE_LENGTH_BYTES + CryptoEngine.TAG_LENGTH_BYTES

    decrypted = engine.decrypt_payload_self_contained(payload)
    assert decrypted == data
