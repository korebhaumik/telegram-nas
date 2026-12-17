import os
from pathlib import Path
from typing import Optional
from pydantic_settings import BaseSettings, SettingsConfigDict
from pydantic import field_validator

BASE_DIR = Path(__file__).resolve().parent

class Settings(BaseSettings):
    # Telegram Bot & Storage Channel
    TELEGRAM_BOT_TOKEN: str = "placeholder_token"
    TELEGRAM_CHANNEL_ID: str = "-1000000000000"
    TELEGRAM_ADMIN_USER_ID: Optional[str] = None
    TELEGRAM_API_BASE_URL: str = "https://api.telegram.org"
    # Largest attachment the admin bot accepts. The hosted Bot API caps bot downloads
    # at 20 MB, so values above 19 only apply with a self-hosted Bot API server.
    BOT_ATTACHMENT_MAX_MB: int = 19
    # Data directory of a self-hosted `telegram-bot-api --local` server, mounted at the
    # same path here. In --local mode getFile returns paths inside it instead of URLs.
    TELEGRAM_LOCAL_FILES_DIR: str = ""
    TELEGRAM_MOCK_MODE: bool = False
    CONFIRM_LEGACY_STORAGE_IDENTITY: bool = False

    # Cryptography
    NAS_MASTER_PASSWORD: str = "default_master_password_please_change"
    NAS_ENCRYPTION_SALT: str = ""
    # Encryption Mode: "aes_256" (strong default), "aes_128" / "fast" (low CPU), "none" (zero-cpu passthrough)
    ENCRYPTION_MODE: str = "aes_256"
    PBKDF2_ITERATIONS: Optional[int] = None
    CHUNK_SIZE_MB: int = 19  # Encrypted payload stays below hosted getFile's 20 MB limit

    # WebNAS Server
    PORT: Optional[int] = None
    SERVER_HOST: str = "127.0.0.1"
    SERVER_PORT: int = 8080

    # CORS Settings (for Vercel or external frontends)
    CORS_ORIGINS: list[str] = [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:8080",
        "http://127.0.0.1:8080",
    ]
    CORS_ORIGIN_REGEX: Optional[str] = None

    # Web Auth (opt in for remote access)
    WEB_AUTH_ENABLED: bool = False
    WEB_USERNAME: str = "admin"
    WEB_PASSWORD: str = "adminpassword"

    # WebDAV
    WEBDAV_ENABLED: bool = True
    WEBDAV_MOUNT_PATH: str = "/webdav"
    WEBDAV_STANDALONE_PORT: bool = False  # If True, also starts legacy Cheroot server on WEBDAV_PORT
    WEBDAV_PORT: int = 8081
    WEBDAV_USERNAME: str = "nasuser"
    WEBDAV_PASSWORD: str = "naspassword"

    # Storage Paths
    DATABASE_URL: str = f"sqlite+aiosqlite:///{BASE_DIR / 'data' / 'telegram_nas.db'}"
    CACHE_DIR: str = str(BASE_DIR / "data" / "cache")
    MAX_CACHE_SIZE_GB: int = 5

    # Local Sync Watcher
    WATCHER_ENABLED: bool = False
    SYNC_FOLDER_PATH: str = "~/TelegramNAS_Sync"
    BACKUP_INTERVAL_HOURS: int = 0
    MAX_CONCURRENT_UPLOADS: int = 3
    # Resumable dashboard uploads: advertised part size, hard per-part cap, idle expiry.
    UPLOAD_PART_MB: int = 8
    UPLOAD_PART_MAX_MB: int = 64
    UPLOAD_SESSION_TTL_HOURS: int = 24

    model_config = SettingsConfigDict(
        env_file=os.environ.get("NAS_ENV_FILE", str(BASE_DIR / ".env")),
        env_file_encoding="utf-8",
        extra="ignore"
    )

    @field_validator("TELEGRAM_CHANNEL_ID")
    @classmethod
    def immutable_channel_id(cls, value):
        import re
        if not re.fullmatch(r"-?[0-9]+", value.strip()):
            raise ValueError("Use the immutable numeric Telegram channel ID, not a mutable @username")
        return str(int(value.strip()))

    @property
    def storage_identity(self) -> dict:
        prefix = self.TELEGRAM_BOT_TOKEN.split(":", 1)[0]
        return {"bot_id": "mock" if self.TELEGRAM_MOCK_MODE else prefix if prefix.isdecimal() else None,
                "channel_id": self.TELEGRAM_CHANNEL_ID}

    @property
    def bot_enabled(self) -> bool:
        """Whether the admin bot should poll for updates."""
        return bool(not self.TELEGRAM_MOCK_MODE and self.TELEGRAM_ADMIN_USER_ID and self.TELEGRAM_BOT_TOKEN
                    and self.TELEGRAM_BOT_TOKEN != "placeholder_token")

    @property
    def chunk_size_bytes(self) -> int:
        # 19 MiB plus GCM tag is below the hosted Bot API's 20 MB download limit.
        clamped_mb = max(1, min(19, self.CHUNK_SIZE_MB))
        return clamped_mb * 1024 * 1024

    @property
    def uses_hosted_bot_api(self) -> bool:
        return self.TELEGRAM_API_BASE_URL.rstrip("/") == "https://api.telegram.org"

    @property
    def bot_attachment_max_bytes(self) -> int:
        limit_mb = max(1, self.BOT_ATTACHMENT_MAX_MB)
        return (min(19, limit_mb) if self.uses_hosted_bot_api else limit_mb) * 1024 * 1024

    @property
    def vault_dir(self) -> Path:
        if not self.DATABASE_URL.startswith("sqlite+aiosqlite:///") or self.DATABASE_URL.endswith(":memory:"):
            return BASE_DIR / "data"
        return Path(self.DATABASE_URL.removeprefix("sqlite+aiosqlite:///")).expanduser().resolve().parent

    @property
    def upload_sessions_dir(self) -> Path:
        return self.vault_dir / "upload-sessions"

    @property
    def resolved_cache_dir(self) -> Path:
        p = Path(os.path.expanduser(self.CACHE_DIR))
        p.mkdir(parents=True, exist_ok=True)
        return p

    @property
    def resolved_sync_folder(self) -> Path:
        p = Path(os.path.expanduser(self.SYNC_FOLDER_PATH))
        p.mkdir(parents=True, exist_ok=True)
        return p

    @property
    def resolved_server_port(self) -> int:
        return self.PORT if self.PORT is not None else self.SERVER_PORT


settings = Settings()
