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


def test_aes_128_fast_mode():
    salt = b"0123456789abcdef"
    engine = CryptoEngine("fast_password", salt=salt, mode="aes_128")
    assert engine.mode == "aes_128"
    assert engine.pbkdf2_iterations == 2000
    assert engine.key_length_bytes == 16
    assert len(engine.master_key) == 16

    file_key = CryptoEngine.generate_file_key(mode="aes_128")
    assert len(file_key) == 16

    data = b"Fast lightweight encryption data payload"
    encrypted, iv, tag = engine.encrypt_chunk(data, key=file_key)
    assert encrypted != data
    assert len(iv) == 12
    assert len(tag) == 16

    decrypted = engine.decrypt_chunk(encrypted, iv, key=file_key)
    assert decrypted == data


def test_none_mode_passthrough():
    engine = CryptoEngine("any_password", mode="none")
    assert engine.mode == "none"

    file_key = CryptoEngine.generate_file_key(mode="none")
    assert file_key == b""

    data = b"Unencrypted passthrough streaming data"
    encrypted, iv, tag = engine.encrypt_chunk(data, key=file_key)
    assert encrypted == data
    assert iv == b"\x00" * 12
    assert tag == b"\x00" * 16

    decrypted = engine.decrypt_chunk(encrypted, iv, key=file_key)
    assert decrypted == data

    # Test key wrapping in none mode
    wrapped_key, w_iv = engine.wrap_file_key(file_key)
    assert wrapped_key == b""
    assert w_iv == b"\x00" * 12
    unwrapped = engine.unwrap_file_key(wrapped_key, w_iv)
    assert unwrapped == b""


def test_cross_mode_decryption_compatibility():
    """Verify that an engine initialized in one mode can decrypt files created in any mode."""
    salt = b"0123456789abcdef"
    engine_256 = CryptoEngine("shared_password", salt=salt, mode="aes_256")
    engine_128 = CryptoEngine("shared_password", salt=salt, mode="aes_128")
    engine_none = CryptoEngine("shared_password", salt=salt, mode="none")

    data = b"Cross-mode compatibility data stream"

    # 1. Encrypted with 256
    fk_256 = CryptoEngine.generate_file_key(mode="aes_256")
    enc_256, iv_256, _ = engine_256.encrypt_chunk(data, key=fk_256)

    # 2. Encrypted with 128
    fk_128 = CryptoEngine.generate_file_key(mode="aes_128")
    enc_128, iv_128, _ = engine_128.encrypt_chunk(data, key=fk_128)

    # 3. Encrypted with none
    fk_none = CryptoEngine.generate_file_key(mode="none")
    enc_none, iv_none, _ = engine_none.encrypt_chunk(data, key=fk_none)

    # Now verify all 3 engines can decrypt each chunk with the corresponding file key
    assert engine_256.decrypt_chunk(enc_128, iv_128, key=fk_128) == data
    assert engine_256.decrypt_chunk(enc_none, iv_none, key=fk_none) == data

    assert engine_128.decrypt_chunk(enc_256, iv_256, key=fk_256) == data
    assert engine_128.decrypt_chunk(enc_none, iv_none, key=fk_none) == data

    assert engine_none.decrypt_chunk(enc_256, iv_256, key=fk_256) == data
    assert engine_none.decrypt_chunk(enc_128, iv_128, key=fk_128) == data

