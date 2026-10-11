import asyncio
import io
import json
import logging
import sqlite3

import pytest
from sqlalchemy import select, update, func
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
from database.models import FileNode, FileChunk, UploadJob, RemoteCleanup, ReadLease, BackupReference
from config import settings
from core.crypto import CryptoEngine, get_persistent_salt, get_crypto_engine
from core.vfs import VFSError


class Stream:
    def __init__(self, content):
        self.data = io.BytesIO(content)

    async def read(self, size=-1):
        return self.data.read(size)


@pytest.mark.asyncio
async def test_task_cancellation_preserves_published_file(vault):
    old = await vault.service.upload(Stream(b"original"), "/", "file")
    blocked = asyncio.Event()

    class BlockedStream:
        async def read(self, size):
            blocked.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(vault.service.upload(BlockedStream(), "/", "file"))
    await blocked.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    async with vault.sessions() as session:
        node = await vault.vfs.get_node_by_id(session, old.id)
        assert node.revision == old.revision
        assert node.encrypted_cek == old.encrypted_cek
        assert not (await session.scalars(select(UploadJob).where(UploadJob.status != "complete"))).all()


@pytest.mark.asyncio
async def test_late_cancel_cannot_claim_completed_upload(vault):
    node = await vault.service.upload(Stream(b"complete"), "/", "file", job_id="receipt")
    assert await vault.service.cancel("receipt") is False
    async with vault.sessions() as session:
        assert (await session.get(UploadJob, "receipt")).status == "complete"
        assert (await vault.vfs.get_node_by_id(session, node.id)).size == 8


@pytest.mark.asyncio
async def test_read_lease_preserves_old_version_until_reader_closes(vault):
    old = await vault.service.upload(Stream(b"original"), "/", "file")
    snapshot, lease = await vault.service.open_read(old.id, old.revision)
    try:
        await vault.service.upload(Stream(b"replacement"), "/", "file")
        await vault.service.cleanup()
        key = vault.crypto.unwrap_file_key(snapshot.encrypted_cek, snapshot.cek_iv)
        assert await vault.service.read_chunk(snapshot.chunks[0], key) == b"original"
        async with vault.sessions() as session:
            assert await session.scalar(select(func.count(RemoteCleanup.id))) == 1
    finally:
        await vault.service.close_read(lease)
    async with vault.sessions() as session:
        await session.execute(update(RemoteCleanup).values(next_attempt_at=None))
        await session.commit()
    await vault.service.cleanup()
    with pytest.raises(FileNotFoundError):
        await vault.tg.download_chunk(old.chunks[0].tg_file_id)


@pytest.mark.asyncio
async def test_revision_pinning_and_reader_cleanup(test_client, vault):
    old = await vault.service.upload(Stream(b"old"), "/", "file")
    new = await vault.service.upload(Stream(b"new content"), "/", "file")
    assert (await test_client.get(f"/api/files/stream/{old.id}?revision={old.revision}")).status_code == 409
    response = await test_client.get(f"/api/files/download/{new.id}?revision={new.revision}")
    assert response.content == b"new content"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert response.headers["etag"]
    full = await test_client.get(f"/api/files/stream/{new.id}", headers={"Range": "bytes=0-1", "If-Range": '"stale"'})
    assert full.status_code == 200 and full.content == b"new content"
    async with vault.sessions() as session:
        assert await session.scalar(select(func.count(ReadLease.id))) == 0


@pytest.mark.asyncio
async def test_backup_references_protect_deleted_content(vault, monkeypatch):
    import core.disaster_recovery as recovery
    from core.maintenance import forget_backup
    monkeypatch.setattr(recovery, "async_session_factory", vault.sessions)
    node = await vault.service.upload(Stream(b"backed up"), "/", "file")
    dr = recovery.DisasterRecovery(vault.crypto)
    dr.tg_client = vault.tg
    await dr.backup_to_telegram()
    async with vault.sessions() as session:
        await vault.vfs.delete_node(session, node.id, permanent=True)
    await vault.service.cleanup()
    assert await vault.tg.download_chunk(node.chunks[0].tg_file_id)
    await forget_backup(vault.service, dr.last_snapshot_id)
    await vault.service.cleanup()
    with pytest.raises(FileNotFoundError):
        await vault.tg.download_chunk(node.chunks[0].tg_file_id)


@pytest.mark.asyncio
async def test_fresh_salt_restore_and_cache_free_read(vault, monkeypatch):
    import core.disaster_recovery as recovery
    monkeypatch.setattr(recovery, "async_session_factory", vault.sessions)
    async def init(**kwargs):
        pass
    monkeypatch.setattr(recovery, "init_db", init)
    monkeypatch.setattr(recovery, "persist_salt", lambda salt: None)
    source = recovery.DisasterRecovery(vault.crypto)
    node = await vault.service.upload(Stream(b"recover me"), "/Inbox", "file")
    payload = source.encode_manifest(await source.generate_manifest_data())
    fresh = CryptoEngine(vault.crypto._password, salt=b"x" * 16, mode=vault.crypto.mode)
    restore = recovery.DisasterRecovery(fresh)
    await restore.restore_from_payload(payload, replace=True)
    assert fresh.salt == vault.crypto.salt
    vault.cache.clear()
    async with vault.sessions() as session:
        restored = await vault.vfs.get_node_by_id(session, node.id)
    key = fresh.unwrap_file_key(restored.encrypted_cek, restored.cek_iv)
    assert await vault.service.read_chunk(restored.chunks[0], key) == b"recover me"


def test_durable_db_salt_wins_after_restore_crash(tmp_path, monkeypatch):
    database = tmp_path / "vault.db"
    with sqlite3.connect(database) as conn:
        conn.execute("CREATE TABLE system_metadata (key TEXT PRIMARY KEY, value TEXT)")
        conn.execute("INSERT INTO system_metadata VALUES ('encryption_salt', ?)", ((b"r" * 16).hex(),))
    (tmp_path / "encryption_salt.hex").write_text((b"s" * 16).hex())
    monkeypatch.setattr(settings, "DATABASE_URL", f"sqlite+aiosqlite:///{database}")
    monkeypatch.setattr(settings, "NAS_ENCRYPTION_SALT", "")
    assert get_persistent_salt() == b"r" * 16
    monkeypatch.setattr(settings, "NAS_ENCRYPTION_SALT", (b"s" * 16).hex())
    with pytest.raises(RuntimeError, match="conflicts"):
        get_persistent_salt()


@pytest.mark.parametrize("mode", ["aes_256", "aes_128", "none"])
def test_password_check_covers_all_storage_modes(mode):
    crypto = CryptoEngine("correct-password", salt=b"a" * 16, mode=mode)
    check = crypto.make_password_check()
    crypto.verify_password_check(check)
    with pytest.raises(Exception):
        CryptoEngine("wrong-password", salt=b"a" * 16, mode=mode).verify_password_check(check)


def test_explicit_crypto_password_does_not_replace_global_engine():
    original = get_crypto_engine()
    other = get_crypto_engine(master_password="another-password")
    assert other is not original
    assert other._password == "another-password"
    assert get_crypto_engine() is original


@pytest.mark.asyncio
async def test_additive_migration_preserves_legacy_root(tmp_path, monkeypatch):
    import database.session as database
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path}/legacy.db")
    from sqlalchemy import text
    async with engine.begin() as connection:
        await connection.execute(text("""CREATE TABLE file_nodes (
            id INTEGER PRIMARY KEY, name VARCHAR(255) NOT NULL, path VARCHAR(1024) NOT NULL UNIQUE,
            is_directory BOOLEAN NOT NULL, size INTEGER NOT NULL, chunks_count INTEGER NOT NULL,
            mime_type VARCHAR(255), sha256_hash VARCHAR(64), encrypted_cek BLOB, cek_iv BLOB,
            created_at DATETIME, updated_at DATETIME, is_trash BOOLEAN NOT NULL,
            parent_id INTEGER REFERENCES file_nodes(id))"""))
        await connection.execute(text("INSERT INTO file_nodes VALUES (7, '', '/', 1, 0, 0, NULL, NULL, NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 0, NULL)"))
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(database, "engine", engine)
    monkeypatch.setattr(database, "async_session_factory", sessions)
    try:
        await database.init_db()
        async with sessions() as session:
            root = await session.get(FileNode, 7)
            assert root.path == "/" and root.revision == 0 and root.trash_origin is None
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_csrf_origin_and_public_minimal_health(test_client, monkeypatch):
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", True)
    response = await test_client.post("/api/files/mkdir", json={"path": "/attack"}, auth=(settings.WEB_USERNAME, settings.WEB_PASSWORD), headers={"Origin": "https://evil.test"})
    assert response.status_code == 403
    assert (await test_client.get("/api/files")).status_code == 401
    health = await test_client.get("/api/system/health")
    assert health.status_code == 200 and "config" not in health.json()


def test_vault_lock_rejects_second_process_handle(tmp_path, monkeypatch):
    from core.vault_lock import vault_lock
    monkeypatch.setattr(settings, "DATABASE_URL", f"sqlite+aiosqlite:///{tmp_path}/vault.db")
    with vault_lock():
        with pytest.raises(RuntimeError, match="already in use"):
            with vault_lock():
                pass


@pytest.mark.asyncio
async def test_legacy_cache_cannot_be_evicted_or_cleared(tmp_path):
    from core.cache import ChunkCacheManager
    cache = ChunkCacheManager(tmp_path, max_size_bytes=1)
    data = b"x" * 20_000_001
    await cache.put_chunk("legacy", data)
    cache.clear()
    assert await cache.get_chunk("legacy") == data
    assert cache.get_stats()["protected_legacy_chunks"] == 1


def test_access_and_exception_logs_redact_secrets():
    from main import SecretRedaction, RedactingAccessFormatter, RedactingFormatter
    record = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d', ("client", "GET", "/api/files/1?access_token=secret.read", "1.1", 200), None)
    SecretRedaction().filter(record)
    formatted = RedactingAccessFormatter('%(client_addr)s - "%(request_line)s" %(status_code)s', use_colors=False).format(record)
    assert "secret.read" not in formatted and "[redacted]" in formatted
    try:
        raise RuntimeError("https://api.telegram.org/bot123456:secret_token/getFile")
    except RuntimeError as exc:
        record = logging.LogRecord("server", logging.ERROR, "", 0, "failed", (), (type(exc), exc, exc.__traceback__))
        assert "secret_token" not in RedactingFormatter("%(message)s").format(record)


@pytest.mark.asyncio
async def test_utf8_basic_login_and_case_insensitive_bearer(test_client, monkeypatch):
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", True)
    monkeypatch.setattr(settings, "WEB_USERNAME", "用户")
    monkeypatch.setattr(settings, "WEB_PASSWORD", "пароль-unique-secret")
    response = await test_client.post("/api/auth/session", auth=(settings.WEB_USERNAME, settings.WEB_PASSWORD))
    assert response.status_code == 200
    token = response.json()["access_token"]
    assert (await test_client.get("/api/files", headers={"Authorization": f"bearer {token}"})).status_code == 200


@pytest.mark.asyncio
async def test_pending_upload_binds_original_storage_identity(vault, monkeypatch):
    import database.session as database
    monkeypatch.setattr(database, "engine", vault.engine)
    monkeypatch.setattr(database, "async_session_factory", vault.sessions)
    await database.init_db()
    async with vault.sessions() as session:
        session.add(UploadJob(id="pending", target_path="/pending", encrypted_cek=b"", cek_iv=b"", mime_type="application/octet-stream",
                              manifest=json.dumps([{"tg_file_id": "mock_pending", "tg_message_id": 21}])))
        await session.commit()
    monkeypatch.setattr(settings, "TELEGRAM_CHANNEL_ID", "-1001111111111")
    with pytest.raises(RuntimeError, match="identity changed"):
        await database.init_db()


@pytest.mark.asyncio
async def test_unsigned_legacy_backup_requires_explicit_opt_in():
    from core.disaster_recovery import DisasterRecovery
    crypto = CryptoEngine("legacy-test-password", salt=b"a" * 16, mode="none")
    payload = crypto.encrypt_payload_self_contained(json.dumps({"version": "1.0", "salt": crypto.salt_hex, "nodes": []}).encode())
    with pytest.raises(ValueError, match="Unauthenticated legacy"):
        await DisasterRecovery(crypto).restore_from_payload(payload)


def test_utc_timestamps_are_unambiguous_for_browsers():
    from datetime import datetime
    node = FileNode(name="file", path="/file", created_at=datetime(2026, 1, 1), updated_at=datetime(2026, 1, 1))
    assert node.to_dict()["created_at"].endswith("+00:00")
    assert node.to_dict()["updated_at"].endswith("+00:00")


@pytest.mark.asyncio
async def test_unauthorized_upload_is_rejected_before_reading_body(test_client, monkeypatch):
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", True)
    consumed = False
    async def body():
        nonlocal consumed
        consumed = True
        yield b"not a multipart body"
    response = await test_client.post("/api/files/upload", content=body(), headers={"Content-Type": "multipart/form-data; boundary=test"})
    assert response.status_code == 401
    assert consumed is False


@pytest.mark.asyncio
async def test_loopback_auth_opt_out_still_rejects_cross_site_writes(test_client, monkeypatch):
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", False)
    response = await test_client.post("/api/files/mkdir", json={"path": "/attack"}, headers={"Origin": "https://evil.test"})
    assert response.status_code == 403
