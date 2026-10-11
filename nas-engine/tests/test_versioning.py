import io
import pytest
from sqlalchemy import select, func
from database.models import BackupReference


class Stream:
    def __init__(self, content):
        self.stream = io.BytesIO(content)

    async def read(self, size):
        return self.stream.read(size)


@pytest.mark.asyncio
async def test_deleted_ids_are_never_reused(vault):
    old = await vault.service.upload(Stream(b"old"), "/", "old")
    async with vault.sessions() as session:
        await vault.vfs.delete_node(session, old.id, permanent=True)
    new = await vault.service.upload(Stream(b"new"), "/", "new")
    assert new.id > old.id


def test_sessions_cannot_survive_engine_epoch_changes():
    from api.auth import issue_token, valid_token, reset_sessions
    token = issue_token()
    assert valid_token(token)
    reset_sessions()
    assert not valid_token(token)
    assert valid_token(issue_token())


@pytest.mark.asyncio
async def test_read_only_cache_atime_is_best_effort(vault, monkeypatch):
    await vault.cache.put_chunk("readonly", b"data")
    def unavailable(*args):
        raise OSError("read-only filesystem")
    monkeypatch.setattr("core.cache.os.utime", unavailable)
    assert await vault.cache.get_chunk("readonly") == b"data"


@pytest.mark.asyncio
async def test_backup_preflight_failure_releases_reservations(vault, monkeypatch):
    import core.disaster_recovery as recovery
    monkeypatch.setattr(recovery, "async_session_factory", vault.sessions)
    await vault.service.upload(Stream(b"content"), "/", "file")
    dr = recovery.DisasterRecovery(vault.crypto)
    dr.tg_client = vault.tg
    def failed(data):
        raise ValueError("preflight failed")
    monkeypatch.setattr(dr, "encode_manifest", failed)
    with pytest.raises(ValueError, match="preflight"):
        await dr.backup_to_telegram()
    async with vault.sessions() as session:
        assert await session.scalar(select(func.count(BackupReference.tg_file_id))) == 0


@pytest.mark.asyncio
async def test_restore_preserves_newer_snapshot_references(vault, monkeypatch):
    import core.disaster_recovery as recovery
    monkeypatch.setattr(recovery, "async_session_factory", vault.sessions)
    async def init(**kwargs):
        pass
    monkeypatch.setattr(recovery, "init_db", init)
    monkeypatch.setattr(recovery, "persist_salt", lambda salt: None)
    dr = recovery.DisasterRecovery(vault.crypto)
    dr.tg_client = vault.tg
    await vault.service.upload(Stream(b"v1"), "/", "file")
    older = dr.encode_manifest(await dr.generate_manifest_data())
    newer = await vault.service.upload(Stream(b"v2"), "/", "file")
    await dr.backup_to_telegram()
    await dr.restore_from_payload(older, replace=True)
    await vault.service.cleanup()
    async with vault.sessions() as session:
        refs = list((await session.scalars(select(BackupReference))).all())
        assert any(r.tg_file_id == newer.chunks[0].tg_file_id for r in refs)
    assert await vault.tg.download_chunk(newer.chunks[0].tg_file_id)


@pytest.mark.asyncio
async def test_replaced_parent_directory_rejects_pending_publication(vault):
    import asyncio
    from core.vfs import VFSError
    async with vault.sessions() as session:
        original = await vault.vfs.create_directory(session, "/parent")
    entered, release = asyncio.Event(), asyncio.Event()
    class BlockedStream(Stream):
        async def read(self, size):
            entered.set()
            await release.wait()
            return await super().read(size)
    task = asyncio.create_task(vault.service.upload(BlockedStream(b"content"), "/parent", "file"))
    await entered.wait()
    async with vault.sessions() as session:
        await vault.vfs.delete_node(session, original.id)
        await vault.vfs.create_directory(session, "/parent")
    release.set()
    with pytest.raises(VFSError, match="directory changed"):
        await task
    async with vault.sessions() as session:
        assert await vault.vfs.get_node_by_path(session, "/parent/file") is None
