import asyncio
import io
import os

import pytest
from starlette.requests import Request

import api.routes_files as files
from config import settings
from core.uploads import UploadService

MIB = 1024 * 1024


class Stream(io.BytesIO):
    async def read(self, size=-1):
        return super().read(size)


def get_request(path):
    return Request({"type": "http", "method": "GET", "path": path, "headers": [], "query_string": b""})


@pytest.fixture
async def stored(vault, monkeypatch):
    monkeypatch.setattr(settings, "CHUNK_SIZE_MB", 1)
    # Prefetch applies to format-1 chunks; format-2 chunks stream segment by segment.
    from core import segments
    from core.chunker import FileChunker
    monkeypatch.setattr(FileChunker, "_seal", lambda self, data, key: (*self.crypto_engine.encrypt_chunk(data, key=key), segments.FORMAT_SINGLE))
    monkeypatch.setattr(files, "cache_mgr", vault.cache)
    monkeypatch.setattr(files, "tg_client", vault.tg)
    payload = os.urandom(4 * MIB + 100)
    node = await vault.service.upload(Stream(payload), "/", "big.bin")
    await asyncio.to_thread(vault.cache.clear)
    return node, payload


def instrument(monkeypatch, delay=0.05, first_delay=None):
    log = []
    original = UploadService.read_chunk

    async def slow(self, chunk, key):
        TASKS.add(asyncio.current_task())
        log.append(("start", chunk.chunk_index))
        await asyncio.sleep(delay if first_delay is None or chunk.chunk_index else first_delay)
        data = await original(self, chunk, key)
        log.append(("end", chunk.chunk_index))
        return data
    monkeypatch.setattr(UploadService, "read_chunk", slow)
    return log


TASKS = set()


def read_chunk_tasks():
    """Background prefetch tasks still running (the caller's own task is excluded)."""
    return [t for t in TASKS if not t.done() and t is not asyncio.current_task()]


@pytest.mark.asyncio
async def test_next_chunk_is_fetched_while_current_one_streams(vault, stored, monkeypatch):
    node, payload = stored
    log = instrument(monkeypatch)
    async with vault.sessions() as db:
        response = await files.send_file(node.id, get_request(f"/api/files/download/{node.id}"), db, False)
        body = b""
        async for piece in response.body_iterator:
            if not body:
                # While the first chunk is still being sent, chunk 1 is already in flight.
                await asyncio.sleep(0)
                assert ("start", 1) in log
            body += piece
    assert body == payload
    starts = [i for kind, i in log if kind == "start"]
    assert starts == [0, 1, 2, 3, 4]
    # Never more than one chunk ahead: chunk N+2 starts only after N+1 finished.
    for n in range(1, 4):
        assert log.index(("start", n + 1)) > log.index(("end", n))


@pytest.mark.asyncio
async def test_disconnect_cancels_the_prefetch_and_releases_the_lease(vault, stored, monkeypatch):
    from sqlalchemy import select
    from database.models import ReadLease
    node, _ = stored
    instrument(monkeypatch, delay=5, first_delay=0)
    async with vault.sessions() as db:
        response = await files.send_file(node.id, get_request(f"/api/files/download/{node.id}"), db, False)
        iterator = response.body_iterator
        await iterator.__anext__()
        await asyncio.sleep(0.01)
        assert read_chunk_tasks(), "prefetch should be running"
        await iterator.aclose()
    await asyncio.sleep(0)
    assert read_chunk_tasks() == []
    async with vault.sessions() as db:
        assert (await db.scalars(select(ReadLease))).all() == []
