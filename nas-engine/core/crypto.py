import os
import secrets
from typing import Tuple, Optional
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def get_persistent_salt() -> bytes:
    """
    Resolves and returns a stable encryption salt.
    Priority:
    1. settings.NAS_ENCRYPTION_SALT (if configured in .env)
    2. data/encryption_salt.hex (fast file cache)
    3. SQLite system_metadata table (key='encryption_salt')
    4. Generate new stable 16-byte salt and persist it to data/encryption_salt.hex
    """
    from config import settings, BASE_DIR
    if settings.NAS_ENCRYPTION_SALT and settings.NAS_ENCRYPTION_SALT.strip():
        return bytes.fromhex(settings.NAS_ENCRYPTION_SALT.strip())

    salt_file = BASE_DIR / "data" / "encryption_salt.hex"
    if salt_file.exists():
        try:
            val = salt_file.read_text().strip()
            if val:
                return bytes.fromhex(val)
        except Exception:
            pass

    db_file = BASE_DIR / "data" / "telegram_nas.db"
    if db_file.exists():
        try:
            import sqlite3
            with sqlite3.connect(str(db_file)) as conn:
                cursor = conn.cursor()
                cursor.execute("SELECT value FROM system_metadata WHERE key='encryption_salt'")
                row = cursor.fetchone()
                if row and row[0]:
                    salt_bytes = bytes.fromhex(row[0].strip())
                    salt_file.parent.mkdir(parents=True, exist_ok=True)
                    salt_file.write_text(salt_bytes.hex())
                    return salt_bytes
        except Exception:
            pass

    new_salt = secrets.token_bytes(16)
    try:
        salt_file.parent.mkdir(parents=True, exist_ok=True)
        salt_file.write_text(new_salt.hex())
    except Exception:
        pass
    return new_salt


def normalize_mode(mode_str: Optional[str]) -> str:
    """Normalizes the encryption mode identifier."""
    if not mode_str:
        return "aes_256"
    m = mode_str.lower().strip()
    if m in ("aes_128", "128", "fast", "low_cpu", "lightweight"):
        return "aes_128"
    if m in ("none", "disabled", "plain", "plaintext", "off", "no_enc"):
        return "none"
    return "aes_256"


_GLOBAL_CRYPTO_ENGINE: Optional["CryptoEngine"] = None


def get_crypto_engine(
    master_password: Optional[str] = None,
    salt: Optional[bytes] = None,
    mode: Optional[str] = None,
) -> "CryptoEngine":
    """Returns the shared CryptoEngine singleton using persistent salt and active mode."""
    global _GLOBAL_CRYPTO_ENGINE
    if _GLOBAL_CRYPTO_ENGINE is None or salt is not None or mode is not None:
        from config import settings
        pwd = master_password or settings.NAS_MASTER_PASSWORD
        chosen_mode = mode or settings.ENCRYPTION_MODE
        engine = CryptoEngine(pwd, salt=salt, mode=chosen_mode)
        if salt is None and mode is None:
            _GLOBAL_CRYPTO_ENGINE = engine
        return engine
    return _GLOBAL_CRYPTO_ENGINE


class CryptoEngine:
    """
    Client-side zero-knowledge encryption engine supporting configurable modes:
    - 'aes_256' (default): AES-256-GCM + 100,000 PBKDF2 iterations
    - 'aes_128' / 'fast': AES-128-GCM + 2,000 PBKDF2 iterations (~40% faster, low CPU)
    - 'none': Plaintext passthrough (0% CPU encryption overhead)
    """

    NONCE_LENGTH_BYTES = 12  # 96 bits for GCM
    TAG_LENGTH_BYTES = 16  # 128 bits auth tag
    SALT_LENGTH_BYTES = 16

    def __init__(
        self,
        master_password: str,
        salt: Optional[bytes] = None,
        mode: Optional[str] = None,
        iterations: Optional[int] = None,
    ):
        if not master_password:
            raise ValueError("Master password must not be empty")

        from config import settings
        self.mode = normalize_mode(mode or getattr(settings, "ENCRYPTION_MODE", "aes_256"))

        # Configure PBKDF2 iterations
        if iterations is not None:
            self.pbkdf2_iterations = iterations
        elif getattr(settings, "PBKDF2_ITERATIONS", None) is not None:
            self.pbkdf2_iterations = settings.PBKDF2_ITERATIONS
        elif self.mode == "aes_128":
            self.pbkdf2_iterations = 2_000
        elif self.mode == "none":
            self.pbkdf2_iterations = 1
        else:
            self.pbkdf2_iterations = 100_000

        # Master key length based on mode
        if self.mode == "aes_128":
            self.key_length_bytes = 16
        elif self.mode == "none":
            self.key_length_bytes = 16
        else:
            self.key_length_bytes = 32

        if salt is None:
            self.salt = get_persistent_salt()
        elif isinstance(salt, str):
            self.salt = bytes.fromhex(salt) if salt else get_persistent_salt()
        else:
            self.salt = salt

        if self.mode == "none":
            self.master_key = b"\x00" * 16
        else:
            self.master_key = self._derive_key(
                master_password.encode("utf-8"),
                self.salt,
                iterations=self.pbkdf2_iterations,
                key_length=self.key_length_bytes,
            )

    @classmethod
    def _derive_key(
        cls,
        password_bytes: bytes,
        salt: bytes,
        iterations: int = 100_000,
        key_length: int = 32,
    ) -> bytes:
        kdf = PBKDF2HMAC(
            algorithm=hashes.SHA256(),
            length=key_length,
            salt=salt,
            iterations=iterations,
        )
        return kdf.derive(password_bytes)

    @classmethod
    def generate_file_key(cls, mode: Optional[str] = None) -> bytes:
        """Generates a random Content Encryption Key (CEK) based on mode."""
        from config import settings
        active_mode = normalize_mode(mode or getattr(settings, "ENCRYPTION_MODE", "aes_256"))
        if active_mode == "none":
            return b""
        elif active_mode == "aes_128":
            return secrets.token_bytes(16)
        else:
            return secrets.token_bytes(32)

    def wrap_file_key(self, file_key: bytes) -> Tuple[bytes, bytes]:
        """
        Encrypts a file's CEK using the Master Key.
        Returns (wrapped_key_payload, iv).
        """
        if file_key == b"" or self.mode == "none":
            return b"", b"\x00" * self.NONCE_LENGTH_BYTES

        aesgcm = AESGCM(self.master_key)
        iv = secrets.token_bytes(self.NONCE_LENGTH_BYTES)
        encrypted_cek = aesgcm.encrypt(iv, file_key, None)
        return encrypted_cek, iv

    def unwrap_file_key(self, wrapped_key: bytes, iv: bytes) -> bytes:
        """
        Decrypts a file's CEK using the Master Key.
        """
        if (not wrapped_key or wrapped_key == b"") and iv == b"\x00" * self.NONCE_LENGTH_BYTES:
            return b""

        aesgcm = AESGCM(self.master_key)
        return aesgcm.decrypt(iv, wrapped_key, None)

    def encrypt_chunk(self, data: bytes, key: Optional[bytes] = None) -> Tuple[bytes, bytes, bytes]:
        """
        Encrypts a chunk of bytes with AES-GCM (or passthrough in none mode).
        Returns:
            - encrypted_payload (ciphertext + 16-byte tag)
            - iv (12-byte nonce)
            - tag (16-byte tag)
        """
        if key == b"" or (key is None and self.mode == "none"):
            # Zero-CPU passthrough mode
            return data, b"\x00" * self.NONCE_LENGTH_BYTES, b"\x00" * self.TAG_LENGTH_BYTES

        enc_key = key if key is not None else self.master_key
        aesgcm = AESGCM(enc_key)
        iv = secrets.token_bytes(self.NONCE_LENGTH_BYTES)
        encrypted = aesgcm.encrypt(iv, data, None)
        tag = encrypted[-self.TAG_LENGTH_BYTES:]
        return encrypted, iv, tag

    def decrypt_chunk(self, encrypted_data: bytes, iv: bytes, key: Optional[bytes] = None) -> bytes:
        """
        Decrypts an AES-GCM chunk (or returns data directly in none mode).
        """
        if iv == b"\x00" * self.NONCE_LENGTH_BYTES and (key is None or key == b""):
            # Zero-CPU passthrough chunk
            return encrypted_data

        enc_key = key if key is not None else self.master_key
        aesgcm = AESGCM(enc_key)
        return aesgcm.decrypt(iv, encrypted_data, None)

    def encrypt_payload_self_contained(self, data: bytes, key: Optional[bytes] = None) -> bytes:
        """
        Creates a self-contained encrypted payload:
        [12-byte IV] + [Ciphertext + 16-byte Tag]
        """
        if self.mode == "none" and not key:
            return (b"\x00" * self.NONCE_LENGTH_BYTES) + (b"\x00" * self.TAG_LENGTH_BYTES) + data

        enc_key = key if key is not None else self.master_key
        aesgcm = AESGCM(enc_key)
        iv = secrets.token_bytes(self.NONCE_LENGTH_BYTES)
        encrypted = aesgcm.encrypt(iv, data, None)
        return iv + encrypted

    def decrypt_payload_self_contained(self, payload: bytes, key: Optional[bytes] = None) -> bytes:
        """
        Decrypts a self-contained payload:
        [12-byte IV] + [Ciphertext + 16-byte Tag]
        """
        if len(payload) < self.NONCE_LENGTH_BYTES + self.TAG_LENGTH_BYTES:
            raise ValueError("Payload is too short to be valid ciphertext")

        iv = payload[:self.NONCE_LENGTH_BYTES]
        if iv == b"\x00" * self.NONCE_LENGTH_BYTES and (key is None or key == b""):
            return payload[self.NONCE_LENGTH_BYTES + self.TAG_LENGTH_BYTES:]

        encrypted = payload[self.NONCE_LENGTH_BYTES:]
        enc_key = key if key is not None else self.master_key
        aesgcm = AESGCM(enc_key)
        return aesgcm.decrypt(iv, encrypted, None)

    @property
    def salt_hex(self) -> str:
        return self.salt.hex()

