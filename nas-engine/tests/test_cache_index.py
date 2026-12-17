import asyncio
import os
import threading
from pathlib import Path

import pytest

import core.cache as cache_module
from core.cache import ChunkCacheManager


@pytest.mark.asyncio
async def test_reads_do_not_wait_for_an_unrelated_write(tmp_path, monkeypatch):
    cache = ChunkCacheManager(tmp_path, max_size_bytes=10 ** 9)
    await cache.put_chunk("ready", b"cached bytes")
    entered, release = threading.Event(), threading.Event()
    real_replace = os.replace

    def slow_replace(src, dst):
        if Path(dst).name == "slow.chunk":
            entered.set()
            release.wait(5)
        return real_replace(src, dst)
    monkeypatch.setattr(cache_module.os, "replace", slow_replace)
    writer = asyncio.create_task(cache.put_chunk("slow", b"x" * 1024))
    await asyncio.to_thread(entered.wait, 5)
    try:
        assert await asyncio.wait_for(cache.get_chunk("ready"), 2) == b"cached bytes"
    finally:
        release.set()
        await writer
    assert await cache.get_chunk("slow") == b"x" * 1024


@pytest.mark.asyncio
async def test_writes_do_not_stat_every_cached_chunk(tmp_path, monkeypatch):
    chunks = tmp_path / "chunks"
    chunks.mkdir()
    for i in range(1000):
        (chunks / f"c{i}.chunk").write_bytes(b"z")
    cache = ChunkCacheManager(tmp_path, max_size_bytes=10 ** 9)
    await cache.put_chunk("first", b"1")  # loads the index once
    calls = []
    real_stat = Path.stat

    def counting_stat(self, *args, **kwargs):
        calls.append(self)
        return real_stat(self, *args, **kwargs)
    monkeypatch.setattr(Path, "stat", counting_stat)
    for i in range(20):
        await cache.put_chunk(f"new{i}", b"payload")
    assert len(calls) < 50, f"{len(calls)} stats for 20 writes"
    assert cache.get_stats()["cached_chunks_count"] == 1021


@pytest.mark.asyncio
async def test_size_limit_holds_after_many_writes_and_evicts_least_recently_used(tmp_path):
    limit = 100 * 1024
    cache = ChunkCacheManager(tmp_path, max_size_bytes=limit)
    for i in range(50):
        await cache.put_chunk(f"k{i}", os.urandom(10 * 1024))
        if i == 5:
            await cache.get_chunk("k0")  # keep k0 recently used
        on_disk = sum(p.stat().st_size for p in (tmp_path / "chunks").glob("*.chunk"))
        assert on_disk <= limit
        assert cache.get_stats()["cached_bytes"] == on_disk
    assert await cache.get_chunk("k1") is None
    assert await cache.get_chunk("k49") is not None


@pytest.mark.asyncio
async def test_managers_on_one_directory_share_their_accounting(tmp_path):
    first = ChunkCacheManager(tmp_path, max_size_bytes=30 * 1024)
    second = ChunkCacheManager(tmp_path, max_size_bytes=30 * 1024)
    await first.put_chunk("a", b"a" * 20 * 1024)
    await second.put_chunk("b", b"b" * 20 * 1024)  # over the limit only when counted together
    on_disk = sum(p.stat().st_size for p in (tmp_path / "chunks").glob("*.chunk"))
    assert on_disk <= 30 * 1024
    assert first.get_stats() == second.get_stats()
    await second.remove_chunk("b")
    assert first.get_stats()["cached_chunks_count"] == len(list((tmp_path / "chunks").glob("*.chunk")))


@pytest.mark.asyncio
async def test_missing_file_reads_as_miss_and_leaves_the_index(tmp_path):
    cache = ChunkCacheManager(tmp_path, max_size_bytes=10 ** 9)
    await cache.put_chunk("gone", b"data")
    (tmp_path / "chunks" / "gone.chunk").unlink()
    assert await cache.get_chunk("gone") is None
    assert cache.get_stats()["cached_chunks_count"] == 0
