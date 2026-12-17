"""Chunk format 2: per-segment sealing, ranged reads and compatibility with format 1."""
import asyncio
import io
import os
import httpx
import pytest
from cryptography.exceptions import InvalidTag
from sqlalchemy import select
from core import segments
from core.chunker import FileChunker
from core.uploads import AsyncReader
from core.vfs import VFSError
from database.models import FileChunk

MIB = segments.SEGMENT_BYTES
DATA = os.urandom(3 * MIB + 12345)

def dav_auth():
    from config import settings
    return settings.WEBDAV_USERNAME, settings.WEBDAV_PASSWORD


async def upload(vault, data=DATA, name="video.bin"):
    return await vault.service.upload(AsyncReader(io.BytesIO(data)), "/", name)


async def chunks_of(vault, node):
    async with vault.sessions() as session:
        return list((await session.scalars(select(FileChunk).where(FileChunk.node_id == node.id).order_by(FileChunk.chunk_index))).all())


def record_ranges(vault, monkeypatch):
    calls = []
    original = vault.tg.stream_range
    async def recording(file_id, start, end, *args, **kwargs):
        call = {"start": start, "end": end, "bytes": 0}
        calls.append(call)
        async for piece in original(file_id, start, end, *args, **kwargs):
            call["bytes"] += len(piece)
            yield piece
    monkeypatch.setattr(vault.tg, "stream_range", recording)
    return calls


def blob_path(vault, chunk):
    return vault.tg._mock_storage_dir / f"{chunk.tg_file_id}.bin"


@pytest.mark.parametrize("size", [1, MIB - 1, MIB, MIB + 1, 3 * MIB + 5])
def test_seal_round_trip(size):
    key, data = os.urandom(32), os.urandom(size)
    payload, base, tag = segments.seal(key, data)
    assert len(payload) == segments.encrypted_size(size) and tag == payload[-16:]
    assert segments.open_payload(key, base, size, payload) == data


def test_tampered_swapped_and_truncated_segments_fail():
    key, data = os.urandom(32), os.urandom(3 * MIB)
    payload, base, _ = segments.seal(key, data)
    span = segments.segment_span(1, len(data))
    tampered = bytearray(payload)
    tampered[span[2] + 10] ^= 1
    with pytest.raises(InvalidTag):
        segments.open_payload(key, base, len(data), tampered)
    first, second = payload[:span[2]], payload[span[2]:span[2] + span[3]]
    swapped = second + first + payload[span[2] + span[3]:]
    with pytest.raises(InvalidTag):
        segments.open_payload(key, base, len(data), swapped)
    # Dropping the last segment and claiming a shorter chunk fails the final-segment flag.
    with pytest.raises(InvalidTag):
        segments.open_payload(key, base, 2 * MIB, payload[:span[2] + span[3]])
    # A segment from another chunk (different base nonce) does not open in this one.
    other, _, _ = segments.seal(key, data)
    with pytest.raises(InvalidTag):
        segments.open_segment(key, base, 1, len(data), other[span[2]:span[2] + span[3]])


@pytest.mark.asyncio
async def test_new_upload_is_format_2_and_downloads_byte_exact(test_client, vault, monkeypatch):
    from config import settings
    monkeypatch.setattr(settings, "CHUNK_SIZE_MB", 2)  # Two chunks, so ranges cross a boundary.
    node = await upload(vault)
    stored = await chunks_of(vault, node)
    assert [c.format_version for c in stored] == [2, 2]
    assert all(c.encrypted_size == segments.encrypted_size(c.plaintext_size) for c in stored)
    await vault.cache.remove_chunk(stored[0].tg_file_id)
    await vault.cache.remove_chunk(stored[1].tg_file_id)

    rest = await test_client.get(f"/api/files/download/{node.id}")
    assert rest.status_code == 200 and rest.content == DATA
    part = await test_client.get(f"/api/files/download/{node.id}", headers={"Range": f"bytes={2 * MIB - 100}-{2 * MIB + 99}"})
    assert part.status_code == 206 and part.content == DATA[2 * MIB - 100:2 * MIB + 100]
    dav = await test_client.get("/webdav/video.bin", auth=dav_auth())
    assert dav.status_code == 200 and dav.content == DATA
    dav_part = await test_client.get("/webdav/video.bin", auth=dav_auth(), headers={"Range": "bytes=1500000-3200000"})
    assert dav_part.status_code == 206 and dav_part.content == DATA[1500000:3200001]


@pytest.mark.asyncio
async def test_format_1_files_still_download_byte_exact(test_client, vault, monkeypatch):
    def legacy_seal(self, data, file_key):
        return (*self.crypto_engine.encrypt_chunk(data, key=file_key), segments.FORMAT_SINGLE)
    monkeypatch.setattr(FileChunker, "_seal", legacy_seal)
    node = await upload(vault, name="legacy.bin")
    stored = await chunks_of(vault, node)
    assert [c.format_version for c in stored] == [1]
    await vault.cache.remove_chunk(stored[0].tg_file_id)
    rest = await test_client.get(f"/api/files/download/{node.id}")
    assert rest.content == DATA
    part = await test_client.get(f"/api/files/download/{node.id}", headers={"Range": "bytes=10-1000009"})
    assert part.content == DATA[10:1000010]
    dav = await test_client.get("/webdav/legacy.bin", auth=dav_auth(), headers={"Range": "bytes=2000000-"})
    assert dav.content == DATA[2000000:]


@pytest.mark.asyncio
async def test_cold_small_range_fetches_only_one_segment(test_client, vault, monkeypatch):
    node = await upload(vault)
    stored = await chunks_of(vault, node)
    await vault.cache.remove_chunk(stored[0].tg_file_id)
    calls = record_ranges(vault, monkeypatch)
    start = 2 * MIB + 4096
    response = await test_client.get(f"/api/files/download/{node.id}", headers={"Range": f"bytes={start}-{start + 1023}"})
    assert response.status_code == 206 and response.content == DATA[start:start + 1024]
    span = segments.segment_span(2, len(DATA))
    assert calls == [{"start": span[2], "end": span[2] + span[3] - 1, "bytes": MIB + 16}]
    assert not await vault.cache.has_chunk(stored[0].tg_file_id)  # Partial reads are not cached.


@pytest.mark.asyncio
async def test_cold_full_read_streams_and_fills_cache(test_client, vault, monkeypatch):
    node = await upload(vault)
    stored = await chunks_of(vault, node)
    await vault.cache.remove_chunk(stored[0].tg_file_id)
    calls = record_ranges(vault, monkeypatch)
    assert (await test_client.get(f"/api/files/download/{node.id}")).content == DATA
    assert len(calls) == 1 and calls[0]["bytes"] == stored[0].encrypted_size
    assert await vault.cache.has_chunk(stored[0].tg_file_id)
    stats = vault.cache.get_stats()  # The streamed entry is counted in the cache index.
    assert stats["cached_chunks_count"] == 1 and stats["cached_bytes"] == stored[0].encrypted_size
    calls.clear()
    assert (await test_client.get(f"/api/files/download/{node.id}")).content == DATA
    assert calls == []


@pytest.mark.asyncio
async def test_corrupt_cache_entry_falls_back_to_telegram(vault):
    node = await upload(vault)
    stored = await chunks_of(vault, node)
    path = vault.cache._get_chunk_path(stored[0].tg_file_id)
    damaged = bytearray(path.read_bytes())
    damaged[segments.segment_span(1, len(DATA))[2] + 3] ^= 1
    path.write_bytes(damaged)
    key = vault.crypto.unwrap_file_key(node.encrypted_cek, node.cek_iv)
    assert await vault.service.read_chunk(stored[0], key) == DATA


@pytest.mark.asyncio
@pytest.mark.parametrize("damage", ["flip", "truncate", "swap"])
async def test_damaged_remote_segment_fails_verification(test_client, vault, damage):
    node = await upload(vault)
    stored = await chunks_of(vault, node)
    await vault.cache.remove_chunk(stored[0].tg_file_id)
    blob = bytearray(blob_path(vault, stored[0]).read_bytes())
    first, second = (segments.segment_span(i, len(DATA)) for i in (1, 2))
    if damage == "flip":
        blob[second[2] + 7] ^= 1
    elif damage == "truncate":
        del blob[-100:]
    else:
        blob[first[2]:second[2] + second[3]] = blob[second[2]:second[2] + second[3]] + blob[first[2]:first[2] + first[3]]
    blob_path(vault, stored[0]).write_bytes(blob)
    key = vault.crypto.unwrap_file_key(node.encrypted_cek, node.cek_iv)
    released = bytearray()
    with pytest.raises(VFSError):
        async for piece in vault.service.iter_range(stored[0], key, 0, len(DATA) - 1):
            released += piece
    # Only the authentic segments before the damage are ever released.
    assert bytes(released) == DATA[:{"flip": 2, "truncate": 3, "swap": 1}[damage] * MIB]


@pytest.mark.asyncio
@pytest.mark.parametrize("honours_range", [True, False])
async def test_client_requests_only_the_range(honours_range):
    from telegram_driver.client import TelegramStorageClient
    blob = os.urandom(5000)
    seen = []
    async def body_of(data):  # A streamed body, as a real download is.
        for at in range(0, len(data), 700):
            yield data[at:at + 700]
    def handler(request):
        if request.url.path.endswith("/getFile"):
            return httpx.Response(200, json={"ok": True, "result": {"file_path": "documents/file_1.bin"}})
        seen.append(request.headers.get("range"))
        if honours_range:
            return httpx.Response(206, content=body_of(blob[1000:2000]), headers={"Content-Range": "bytes 1000-1999/5000"})
        return httpx.Response(200, content=body_of(blob))
    client = TelegramStorageClient(mock_mode=False)
    client.mock_mode = False  # The test environment forces mock mode on.
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    client._loop = asyncio.get_running_loop()
    try:
        body = b"".join([piece async for piece in client.stream_range("file-id", 1000, 1999, piece_bytes=300)])
    finally:
        await client.close()
    assert seen == ["bytes=1000-1999"] and body == blob[1000:2000]


@pytest.mark.asyncio
async def test_remote_audit_checks_both_formats(vault, monkeypatch):
    from core.maintenance import audit_vault
    await upload(vault, name="new.bin")
    def legacy_seal(self, data, file_key):
        return (*self.crypto_engine.encrypt_chunk(data, key=file_key), segments.FORMAT_SINGLE)
    with monkeypatch.context() as patch:
        patch.setattr(FileChunker, "_seal", legacy_seal)
        await upload(vault, name="old.bin")
    assert await audit_vault(vault.service, remote=True) == []
    node = await upload(vault, name="broken.bin")
    stored = (await chunks_of(vault, node))[0]
    blob = bytearray(blob_path(vault, stored).read_bytes())
    blob[5] ^= 1
    blob_path(vault, stored).write_bytes(blob)
    findings = await audit_vault(vault.service, remote=True)
    assert [f["path"] for f in findings] == ["/broken.bin"]


@pytest.mark.asyncio
async def test_existing_chunks_migrate_as_format_1(tmp_path, monkeypatch):
    import database.session as database
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path}/legacy.db")
    async with engine.begin() as connection:
        await connection.execute(text("""CREATE TABLE file_chunks (id INTEGER PRIMARY KEY, node_id INTEGER NOT NULL,
            chunk_index INTEGER NOT NULL, tg_file_id VARCHAR(256), tg_message_id INTEGER, plaintext_size INTEGER NOT NULL,
            encrypted_size INTEGER NOT NULL, iv BLOB NOT NULL, tag BLOB NOT NULL, sha256_hash VARCHAR(64) NOT NULL)"""))
        await connection.execute(text("INSERT INTO file_chunks VALUES (1, 9, 0, 'f', 1, 10, 26, x'00', x'00', 'h')"))
    monkeypatch.setattr(database, "engine", engine)
    monkeypatch.setattr(database, "async_session_factory", async_sessionmaker(engine, expire_on_commit=False))
    try:
        await database.init_db()
        async with engine.connect() as connection:
            assert (await connection.execute(text("SELECT format_version FROM file_chunks WHERE id = 1"))).scalar() == 1
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_sealed_bytearray_uploads_over_http():
    from telegram_driver.client import TelegramStorageClient
    payload, _, _ = segments.seal(os.urandom(32), os.urandom(MIB + 7))
    received = []
    async def handler(request):
        body = await request.aread()
        received.append((request.headers.get("content-length"), body))
        return httpx.Response(200, json={"ok": True, "result": {"message_id": 3, "document": {"file_id": "f"}}})
    client = TelegramStorageClient(mock_mode=False)
    client.mock_mode = False
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    client._loop = asyncio.get_running_loop()
    try:
        assert await client.upload_chunk(payload, "x.bin") == ("f", 3)
    finally:
        await client.close()
    length, body = received[0]
    assert int(length) == len(body) and bytes(payload) in body


@pytest.mark.asyncio
async def test_local_bot_api_ranges_seek_in_the_data_directory(tmp_path, monkeypatch):
    from config import settings
    from telegram_driver.client import TelegramStorageClient, TelegramAPIError
    blob = os.urandom(5000)
    (tmp_path / "documents").mkdir()
    (tmp_path / "documents" / "file_1.bin").write_bytes(blob)
    monkeypatch.setattr(settings, "TELEGRAM_LOCAL_FILES_DIR", str(tmp_path))
    paths = [str(tmp_path / "documents" / "file_1.bin"), "/etc/hosts"]
    def handler(request):
        return httpx.Response(200, json={"ok": True, "result": {"file_path": paths.pop(0)}})
    client = TelegramStorageClient(mock_mode=False)
    client.mock_mode = False
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    client._loop = asyncio.get_running_loop()
    try:
        assert b"".join([p async for p in client.stream_range("f", 1000, 1999, piece_bytes=300)]) == blob[1000:2000]
        with pytest.raises(TelegramAPIError):  # Paths outside the data directory are refused.
            [p async for p in client.stream_range("f", 0, 10)]
    finally:
        await client.close()
