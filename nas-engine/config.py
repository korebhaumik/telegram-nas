import os
from pathlib import Path
from typing import Optional
from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent

class Settings(BaseSettings):
    # Telegram Bot & Storage Channel
    TELEGRAM_BOT_TOKEN: str = "placeholder_token"
    TELEGRAM_CHANNEL_ID: str = "-1000000000000"
    TELEGRAM_ADMIN_USER_ID: Optional[str] = None

    # Cryptography
    NAS_MASTER_PASSWORD: str = "default_master_password_please_change"
    NAS_ENCRYPTION_SALT: str = ""
    # Encryption Mode: "aes_256" (strong default), "aes_128" / "fast" (low CPU), "none" (zero-cpu passthrough)
    ENCRYPTION_MODE: str = "aes_256"
    PBKDF2_ITERATIONS: Optional[int] = None
    CHUNK_SIZE_MB: int = 30  # Default 30MB

    # WebNAS Server
    PORT: Optional[int] = None
    SERVER_HOST: str = "0.0.0.0"
    SERVER_PORT: int = 8080

    # CORS Settings (for Vercel or external frontends)
    CORS_ORIGINS: list[str] = [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:8080",
        "http://127.0.0.1:8080",
    ]
    CORS_ORIGIN_REGEX: Optional[str] = r"https://.*\.vercel\.app"

    # Web Auth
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

    model_config = SettingsConfigDict(
        env_file=str(BASE_DIR / ".env"),
        env_file_encoding="utf-8",
        extra="ignore"
    )

    @property
    def chunk_size_bytes(self) -> int:
        # Clamp chunk size between 1MB and 49MB (Telegram Bot API limit is 50MB)
        clamped_mb = max(1, min(49, self.CHUNK_SIZE_MB))
        return clamped_mb * 1024 * 1024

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
