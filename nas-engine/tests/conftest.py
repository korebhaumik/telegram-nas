"""Never let a test read/write the user's vault or contact Telegram."""
import os
import tempfile

_SANDBOX = tempfile.TemporaryDirectory(prefix="telegram-nas-tests-")
os.environ.update({
    "NAS_ENV_FILE": f"{_SANDBOX.name}/no-env-file",
    "DATABASE_URL": f"sqlite+aiosqlite:///{_SANDBOX.name}/vault.db",
    "CACHE_DIR": f"{_SANDBOX.name}/cache",
    "TELEGRAM_BOT_TOKEN": "mock_test_token",
    "TELEGRAM_MOCK_MODE": "true",
    "TELEGRAM_ADMIN_USER_ID": "12345",
    "NAS_MASTER_PASSWORD": "isolated-test-password",
    "NAS_ENCRYPTION_SALT": "00112233445566778899aabbccddeeff",
    "ENCRYPTION_MODE": "aes_256",
    "SERVER_HOST": "127.0.0.1",
    "WEB_AUTH_ENABLED": "false",
    "WATCHER_ENABLED": "false",
    "WEBDAV_ENABLED": "true",
    "WEBDAV_STANDALONE_PORT": "false",
    "WEBDAV_MOUNT_PATH": "/webdav",
    "CORS_ORIGIN_REGEX": r"https://my-frontend\.vercel\.app",
    "MAX_CACHE_SIZE_GB": "5",
})

import asyncio
import pytest_asyncio
from sqlalchemy import event
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from httpx import AsyncClient, ASGITransport


@pytest_asyncio.fixture
async def vault(monkeypatch, tmp_path):
    from database.models import Base
    from core.crypto import get_crypto_engine
    from core.vfs import VirtualFileSystem
    from core.uploads import UploadService
    from core.cache import ChunkCacheManager
    from telegram_driver.client import TelegramStorageClient
    from pathlib import Path
    from types import SimpleNamespace
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path}/vault.db")
    @event.listens_for(engine.sync_engine, "connect")
    def enable_fk(connection, _):
        connection.execute("PRAGMA foreign_keys=ON")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    sessions = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    crypto = get_crypto_engine()
    vfs = VirtualFileSystem(crypto)
    async with sessions() as session:
        await vfs.create_directory(session, "/")
        await vfs.create_directory(session, "/Inbox")
    with tempfile.TemporaryDirectory(dir=_SANDBOX.name) as directory:
        cache = ChunkCacheManager(Path(directory))
        tg = TelegramStorageClient(mock_mode=True)
        service = UploadService(crypto, tg, cache, sessions)
        yield SimpleNamespace(engine=engine, sessions=sessions, crypto=crypto, vfs=vfs, service=service, cache=cache, tg=tg)
        await tg.close()
    await engine.dispose()


@pytest_asyncio.fixture
async def test_client(vault, monkeypatch):
    from database.session import get_db
    from main import app
    import api.routes_files as files
    import api.routes_system as system
    import webdav_server.provider as dav
    monkeypatch.setattr(dav, "async_session_factory", vault.sessions)
    monkeypatch.setattr(files, "cache_mgr", vault.cache)
    monkeypatch.setattr(files, "tg_client", vault.tg)
    monkeypatch.setattr(system, "cache_mgr", vault.cache)
    for provider in dav._providers:
        monkeypatch.setattr(provider, "cache_mgr", vault.cache)
        monkeypatch.setattr(provider, "tg_client", vault.tg)
    dav.set_async_loop(asyncio.get_running_loop())
    app.state.telegram_online = True
    async def database():
        async with vault.sessions() as session:
            try:
                yield session
                await session.commit()
            except BaseException:
                await session.rollback()
                raise
    app.dependency_overrides[get_db] = database
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://localhost") as client:
            yield client
    finally:
        app.dependency_overrides.clear()
