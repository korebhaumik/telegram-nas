import os
import secrets
from typing import Tuple, Optional
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def get_persistent_salt() -> bytes:
    """DB metadata is authoritative after restore; file is a first-boot cache."""
    from config import settings
    from pathlib import Path
    import sqlite3
    from urllib.parse import quote
    def parse(value):
        salt = bytes.fromhex(value.strip())
        if len(salt) != 16:
            raise ValueError("Vault salt must contain exactly 16 bytes")
        return salt
    configured = parse(settings.NAS_ENCRYPTION_SALT) if settings.NAS_ENCRYPTION_SALT.strip() else None
    db_salt = None
    if settings.DATABASE_URL.startswith("sqlite+aiosqlite:///") and not settings.DATABASE_URL.endswith(":memory:"):
        db_file = Path(settings.DATABASE_URL.removeprefix("sqlite+aiosqlite:///")).expanduser().resolve()
        if db_file.exists():
            try:
                with sqlite3.connect(f"file:{quote(str(db_file))}?mode=ro", uri=True) as conn:
                    row = conn.execute("SELECT value FROM system_metadata WHERE key='encryption_salt'").fetchone()
                    if row:
                        db_salt = parse(row[0])
            except sqlite3.OperationalError as exc:
                if "no such table" not in str(exc):
                    raise
    if configured:
        if db_salt and configured != db_salt:
            raise RuntimeError("NAS_ENCRYPTION_SALT conflicts with durable vault metadata")
        return configured
    if db_salt:
        return db_salt
    salt_file = settings.vault_dir / "encryption_salt.hex"
    import fcntl
    salt_file.parent.mkdir(parents=True, exist_ok=True)
    with (salt_file.parent / ".salt.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if salt_file.exists():
            return parse(salt_file.read_text())
        salt = secrets.token_bytes(16)
        persist_salt(salt)
        return salt


def persist_salt(salt: bytes):
    from config import settings
    import tempfile
    from pathlib import Path
    destination = settings.vault_dir / "encryption_salt.hex"
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(dir=destination.parent, prefix=".salt-")
    try:
        with os.fdopen(fd, "w") as output:
            output.write(salt.hex())
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, destination)
    finally:
        Path(temp).unlink(missing_ok=True)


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
    if _GLOBAL_CRYPTO_ENGINE is None or master_password is not None or salt is not None or mode is not None:
        from config import settings
        pwd = settings.NAS_MASTER_PASSWORD if master_password is None else master_password
        chosen_mode = mode or settings.ENCRYPTION_MODE
        engine = CryptoEngine(pwd, salt=salt, mode=chosen_mode)
        if master_password is None and salt is None and mode is None:
            _GLOBAL_CRYPTO_ENGINE = engine
        return engine
    return _GLOBAL_CRYPTO_ENGINE


class CryptoEngine:
    """
    Engine-side encryption (the engine holds the master key) supporting configurable modes:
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
        self._password = master_password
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
        if len(self.salt) != 16:
            raise ValueError("Vault salt must contain exactly 16 bytes")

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
        if iv == b"\x00" * self.NONCE_LENGTH_BYTES and (key == b"" or (key is None and self.mode == "none")):
            # Passthrough requires an explicit plaintext key or plaintext vault.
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
        if iv == b"\x00" * self.NONCE_LENGTH_BYTES:
            if self.mode != "none" or key not in (None, b""):
                raise ValueError("Unauthenticated plaintext payload rejected")
            return payload[self.NONCE_LENGTH_BYTES + self.TAG_LENGTH_BYTES:]

        encrypted = payload[self.NONCE_LENGTH_BYTES:]
        enc_key = key if key is not None else self.master_key
        aesgcm = AESGCM(enc_key)
        return aesgcm.decrypt(iv, encrypted, None)

    def make_password_check(self) -> str:
        key = self._derive_key(self._password.encode(), self.salt, iterations=100_000)
        iv = secrets.token_bytes(12)
        return "v2:" + (iv + AESGCM(key).encrypt(iv, b"telegram-nas-vault-key-check-v1", None)).hex()

    def verify_password_check(self, value: str):
        if value.startswith("v2:"):
            payload = bytes.fromhex(value[3:])
            key = self._derive_key(self._password.encode(), self.salt, iterations=100_000)
            plain = AESGCM(key).decrypt(payload[:12], payload[12:], None)
        else:
            plain = self.decrypt_payload_self_contained(bytes.fromhex(value))
        if plain != b"telegram-nas-vault-key-check-v1":
            raise ValueError("Invalid vault password check")

    @property
    def salt_hex(self) -> str:
        return self.salt.hex()

