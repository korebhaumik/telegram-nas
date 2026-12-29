import asyncio
import io
import json
from uuid import uuid4
import pytest
from sqlalchemy import select, func
from config import settings
from core.uploads import AsyncReader
from core.vfs import VFSError
from database.models import FileNode, FileChunk, UploadJob, RemoteCleanup


async def upload(vault, data=b"original bytes", name="file.txt", parent="/"):
    return await vault.service.upload(AsyncReader(io.BytesIO(data)), parent, name)


async def read(vault, node):
    key = vault.crypto.unwrap_file_key(node.encrypted_cek, node.cek_iv)
    return b"".join([await vault.service.read_chunk(c, key) for c in node.chunks])


@pytest.mark.asyncio
async def test_failed_overwrite_preserves_original(vault, monkeypatch):
    original = await upload(vault)
    from telegram_driver.client import TelegramAuthError
    async def fail(*args, **kwargs):
        raise TelegramAuthError("sendDocument", 401, "Unauthorized")
    monkeypatch.setattr(vault.tg, "upload_chunk", fail)
    with pytest.raises(TelegramAuthError):
        await upload(vault, b"replacement")
    async with vault.sessions() as session:
        node = await vault.vfs.get_node_by_id(session, original.id)
        assert node.sha256_hash == original.sha256_hash
        assert await read(vault, node) == b"original bytes"
        assert await session.scalar(select(func.count(UploadJob.id)).where(UploadJob.status != "complete")) == 0


@pytest.mark.asyncio
async def test_partial_upload_not_visible_and_reconciled(vault, monkeypatch):
    from core.chunker import FileChunker
    import core.uploads as uploads
    monkeypatch.setattr(uploads, "FileChunker", lambda crypto, size: FileChunker(crypto, 4))
    real_upload = vault.tg.upload_chunk
    count = 0
    async def fail_second(*args, **kwargs):
        nonlocal count
        count += 1
        if count == 2:
            async with vault.sessions() as session:
                assert await vault.vfs.get_node_by_path(session, "/partial") is None
            raise RuntimeError("Injected failure")
        return await real_upload(*args, **kwargs)
    monkeypatch.setattr(vault.tg, "upload_chunk", fail_second)
    with pytest.raises(RuntimeError):
        await upload(vault, b"12345678", "partial")
    async with vault.sessions() as session:
        assert await session.scalar(select(func.count(RemoteCleanup.id))) == 1
    await vault.service.cleanup()
    async with vault.sessions() as session:
        assert await session.scalar(select(func.count(RemoteCleanup.id))) == 0


@pytest.mark.asyncio
async def test_concurrent_writers_publish_only_one_version(vault, monkeypatch):
    await upload(vault)
    barrier = asyncio.Event()
    real_upload = vault.tg.upload_chunk
    arrivals = 0
    async def gated(*args, **kwargs):
        nonlocal arrivals
        arrivals += 1
        if arrivals == 2:
            barrier.set()
        await asyncio.wait_for(barrier.wait(), 3)
        return await real_upload(*args, **kwargs)
    monkeypatch.setattr(vault.tg, "upload_chunk", gated)
    results = await asyncio.gather(upload(vault, b"writer one"), upload(vault, b"writer two"), return_exceptions=True)
    assert sum(isinstance(n, FileNode) for n in results) == 1
    assert sum(isinstance(n, VFSError) for n in results) == 1
    async with vault.sessions() as session:
        node = await vault.vfs.get_node_by_path(session, "/file.txt")
        assert await read(vault, node) in (b"writer one", b"writer two")


@pytest.mark.asyncio
async def test_root_cycles_types_names_and_collisions(vault):
    async with vault.sessions() as session:
        root = await vault.vfs.get_node_by_path(session, "/")
        with pytest.raises(VFSError):
            await vault.vfs.delete_node(session, root.id)
        await session.rollback()
        parent = await vault.vfs.create_directory(session, "/a")
        child = await vault.vfs.create_directory(session, "/a/b")
        with pytest.raises(VFSError):
            await vault.vfs.move_node(session, parent.id, child.id)
        await session.rollback()
        await vault.vfs.create_file_node(session, "/", "regular", 0)
        with pytest.raises(VFSError):
            await vault.vfs.create_directory(session, "/regular/child")
        await session.rollback()
        for path in ("/../bad", "/a/./bad", "/bad\nname"):
            with pytest.raises(VFSError):
                await vault.vfs.create_directory(session, path)
            await session.rollback()


@pytest.mark.asyncio
async def test_literal_subtrees_trash_batches_and_name_reuse(vault):
    first = await upload(vault, name="first", parent="/wild_")
    independent = await upload(vault, name="independent", parent="/wild_")
    unrelated = await upload(vault, name="other", parent="/wildX")
    async with vault.sessions() as session:
        await vault.vfs.delete_node(session, independent.id)
        folder = await vault.vfs.get_node_by_path(session, "/wild_")
        folder_id = folder.id
        await vault.vfs.delete_node(session, folder.id)
        assert not (await vault.vfs.get_node_by_id(session, unrelated.id)).is_trash
        await vault.vfs.restore_from_trash(session, folder_id)
        assert (await vault.vfs.get_node_by_id(session, independent.id)).is_trash
        assert not (await vault.vfs.get_node_by_id(session, first.id)).is_trash
        await vault.vfs.delete_node(session, first.id)
        trash = await vault.vfs.list_directory(session, include_trash=True)
        assert first.id in {n.id for n in trash}
    replacement = await upload(vault, b"new", "first", "/wild_")
    assert replacement.id != first.id
    async with vault.sessions() as session:
        with pytest.raises(VFSError):
            await vault.vfs.restore_from_trash(session, first.id)


@pytest.mark.asyncio
async def test_corrupt_cache_refetched_and_cache_free_reads(vault):
    node = await upload(vault)
    await vault.cache.put_chunk(node.chunks[0].tg_file_id, b"corrupt")
    assert await read(vault, node) == b"original bytes"
    vault.cache.clear()
    assert await read(vault, node) == b"original bytes"


@pytest.mark.asyncio
async def test_cancel_before_body_is_processed(test_client):
    job_id = uuid4().hex
    assert (await test_client.delete(f"/api/files/uploads/{job_id}")).status_code == 200
    response = await test_client.post("/api/files/upload", files={"file": ("cancelled", b"bytes")}, data={"upload_id": job_id})
    assert response.status_code == 409
    nodes = (await test_client.get("/api/files")).json()["items"]
    assert "cancelled" not in {n["name"] for n in nodes}


@pytest.mark.asyncio
@pytest.mark.parametrize("range_header,expected,status", [
    ("bytes=-3", b"789", 206), ("bytes=8-999", b"89", 206),
    ("bytes=4-", b"456789", 206), ("bytes=99-", b"", 416),
    ("garbagebytes=1-2", b"", 416), ("bytes=0-1,4-5", b"0123456789", 200),
])
async def test_download_range_contract(test_client, range_header, expected, status):
    response = await test_client.post("/api/files/upload", files={"file": ("range.txt", b"0123456789")})
    node_id = response.json()["node"]["id"]
    response = await test_client.get(f"/api/files/download/{node_id}", headers={"Range": range_header})
    assert response.status_code == status
    if status != 416:
        assert response.content == expected
    else:
        assert response.headers["content-range"] == "bytes */10"


@pytest.mark.asyncio
async def test_unicode_headers_and_active_content(test_client):
    response = await test_client.post("/api/files/upload", files={"file": ('résumé_日本.html', b"<script>alert(1)</script>", "text/html")})
    node_id = response.json()["node"]["id"]
    response = await test_client.get(f"/api/files/download/{node_id}?inline=true")
    assert response.status_code == 200
    assert response.headers["content-disposition"].startswith("attachment")
    assert "filename*=UTF-8''" in response.headers["content-disposition"]
    assert "sandbox" in response.headers["content-security-policy"]


def test_dashboard_auth_defaults_to_disabled(monkeypatch):
    from config import Settings
    monkeypatch.delenv("WEB_AUTH_ENABLED", raising=False)
    assert Settings(_env_file=None).WEB_AUTH_ENABLED is False
    monkeypatch.setenv("WEB_AUTH_ENABLED", "true")
    assert Settings(_env_file=None).WEB_AUTH_ENABLED is True


@pytest.mark.asyncio
async def test_auth_is_enforced_and_sessions_work(test_client, monkeypatch):
    from config import settings
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", True)
    monkeypatch.setattr(settings, "WEB_USERNAME", "audit")
    monkeypatch.setattr(settings, "WEB_PASSWORD", "strong-test-password")
    assert (await test_client.get("/api/files")).status_code == 401
    assert (await test_client.post("/api/files/mkdir", json={"path": "/denied"})).status_code == 401
    response = await test_client.post("/api/auth/session", auth=("audit", "strong-test-password"))
    assert response.status_code == 200
    headers = {"Authorization": "Bearer " + response.json()["access_token"]}
    assert (await test_client.get("/api/files", headers=headers)).status_code == 200
    assert (await test_client.get("/api/files", headers={"Authorization": "Bearer forged"})).status_code == 401


@pytest.mark.asyncio
async def test_webdav_recursive_copy_survives_purge(test_client, vault):
    from config import settings
    auth = (settings.WEBDAV_USERNAME, settings.WEBDAV_PASSWORD)
    response = await test_client.request("PUT", "/webdav/source/sub/file.txt", content=b"DAV data", auth=auth)
    assert response.status_code == 409  # WebDAV requires an existing parent.
    await test_client.post("/api/files/mkdir", json={"path": "/source/sub"})
    response = await test_client.request("PUT", "/webdav/source/sub/file.txt", content=b"DAV data", auth=auth)
    assert response.status_code in (200, 201, 204)
    response = await test_client.request("COPY", "/webdav/source", headers={"Destination": "http://localhost/webdav/copy", "Depth": "infinity"}, auth=auth)
    assert response.status_code in (201, 204), response.text
    async with vault.sessions() as session:
        source = await vault.vfs.get_node_by_path(session, "/source")
        clone = await vault.vfs.get_node_by_path(session, "/copy/sub/file.txt")
        assert clone is not None
        await vault.vfs.delete_node(session, source.id, permanent=True)
    await vault.service.cleanup()
    vault.cache.clear()
    response = await test_client.request("GET", "/webdav/copy/sub/file.txt", headers={"Range": "bytes=4-7"}, auth=auth)
    assert response.status_code == 206
    assert response.content == b"data"


def test_recovery_header_works_with_fresh_salt_and_rejects_tampering():
    from core.crypto import CryptoEngine
    from core.disaster_recovery import DisasterRecovery
    original = DisasterRecovery(CryptoEngine("recovery", salt=b"a"*16))
    fresh = DisasterRecovery(CryptoEngine("recovery", salt=b"b"*16))
    payload = original.encode_manifest({"version": 2, "nodes": []})
    data, recovered = fresh.decode_manifest(payload)
    assert recovered.salt == b"a"*16
    assert data["version"] == 2
    with pytest.raises(Exception):
        fresh.decode_manifest(payload[:-1] + bytes([payload[-1] ^ 1]))
    with pytest.raises(ValueError):
        fresh.decode_manifest(b"\x00"*28 + b'{"version":2,"nodes":[]}')


@pytest.mark.asyncio
async def test_restore_replaces_seed_ids_and_preserves_keys(vault, monkeypatch):
    import core.disaster_recovery as recovery
    from database.models import SystemMetadata
    monkeypatch.setattr(recovery, "async_session_factory", vault.sessions)
    async def init(**kwargs):
        pass
    monkeypatch.setattr(recovery, "init_db", init)
    monkeypatch.setattr(recovery, "persist_salt", lambda salt: None)
    node = await upload(vault, b"recoverable", "file", "/nested")
    dr = recovery.DisasterRecovery(vault.crypto)
    payload = dr.encode_manifest(await dr.generate_manifest_data())
    await dr.restore_from_payload(payload, replace=True)
    async with vault.sessions() as session:
        restored = await vault.vfs.get_node_by_path(session, "/nested/file")
        assert restored.id == node.id
        assert await read(vault, restored) == b"recoverable"
        assert (await session.get(SystemMetadata, "encryption_salt")).value == vault.crypto.salt_hex


@pytest.mark.asyncio
@pytest.mark.parametrize("headers,status", [
    ({"Host": "evil.example:8080"}, 403),
    ({"Host": "localhost.evil.example"}, 403),
    ({"Host": "127.0.0.1.evil.example"}, 403),
    ({"Host": "localhost:8080", "X-Forwarded-Host": "evil.example:3000"}, 403),
    ({"Host": "[bad"}, 403),
    ({"Host": "localhost:8080"}, 200),
    ({"Host": "127.0.0.1:8080", "X-Forwarded-Host": "localhost:3000"}, 200),
    ({"Host": "[::1]:8080"}, 200),
    ({"Host": "192.168.1.50:8080"}, 200),
    ({"Host": "my-frontend.vercel.app"}, 200),
])
async def test_rebound_hosts_are_rejected_without_login(test_client, monkeypatch, headers, status):
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", False)
    assert (await test_client.get("/api/files", headers=headers)).status_code == status


@pytest.mark.asyncio
async def test_rebound_page_cannot_write_as_same_origin(test_client, monkeypatch):
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", False)
    headers = {"Host": "evil.example", "Origin": "http://evil.example"}
    assert (await test_client.post("/api/files/mkdir", json={"path": "/attack"}, headers=headers)).status_code == 403
    # Any name works once a login is required.
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", True)
    auth = (settings.WEB_USERNAME, settings.WEB_PASSWORD)
    assert (await test_client.get("/api/files", headers={"Host": "nas.example"}, auth=auth)).status_code == 200
