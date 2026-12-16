import io
import pytest
from sqlalchemy import update
from core.crypto import CryptoEngine
from core.startup import existing_vault_unlocks
from database.models import FileNode
from config import settings


class Stream:
    def __init__(self, value):
        self.stream = io.BytesIO(value)

    async def read(self, size):
        return self.stream.read(size)


@pytest.mark.asyncio
async def test_existing_vault_password_is_verified_without_mutation(vault, monkeypatch):
    node = await vault.service.upload(Stream(b"legacy data"), "/", "file")
    monkeypatch.setattr(settings, "DATABASE_URL", str(vault.engine.url))
    assert existing_vault_unlocks(vault.crypto, settings)
    async with vault.sessions() as session:
        current = await vault.vfs.get_node_by_id(session, node.id)
        assert current.encrypted_cek == node.encrypted_cek
        assert current.revision == node.revision


@pytest.mark.asyncio
async def test_wrong_legacy_password_is_not_accepted(vault, monkeypatch):
    await vault.service.upload(Stream(b"legacy data"), "/", "file")
    monkeypatch.setattr(settings, "DATABASE_URL", str(vault.engine.url))
    wrong = CryptoEngine("wrong-password", salt=vault.crypto.salt, mode=vault.crypto.mode)
    assert not existing_vault_unlocks(wrong, settings)


@pytest.mark.asyncio
async def test_empty_vault_does_not_bypass_new_password_policy(vault, monkeypatch):
    monkeypatch.setattr(settings, "DATABASE_URL", str(vault.engine.url))
    assert not existing_vault_unlocks(vault.crypto, settings)


@pytest.mark.asyncio
async def test_corrupt_key_does_not_bypass_password_policy(vault, monkeypatch):
    node = await vault.service.upload(Stream(b"legacy data"), "/", "file")
    async with vault.sessions() as session:
        await session.execute(update(FileNode).where(FileNode.id == node.id).values(encrypted_cek=b"corrupt"))
        await session.commit()
    monkeypatch.setattr(settings, "DATABASE_URL", str(vault.engine.url))
    assert not existing_vault_unlocks(vault.crypto, settings)


def test_engine_import_skips_aiogram_when_bot_disabled():
    # aiogram costs ~130 MB resident; small hosts must not pay for an unused bot.
    import os, subprocess, sys
    from pathlib import Path
    code = "import sys, main; assert 'aiogram' not in sys.modules, 'aiogram imported eagerly'"
    env = dict(os.environ, TELEGRAM_ADMIN_USER_ID="")
    subprocess.run([sys.executable, "-c", code], check=True, env=env, cwd=Path(__file__).resolve().parents[1])
