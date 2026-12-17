import asyncio
import sqlite3

import pytest
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import create_async_engine

from database.session import configure_sqlite_connection


def wal_engine(path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{path}")
    event.listen(engine.sync_engine, "connect", lambda connection, _: configure_sqlite_connection(connection))
    return engine


@pytest.mark.asyncio
async def test_engine_connections_use_wal():
    from database.session import engine
    async with engine.connect() as connection:
        assert (await connection.execute(text("PRAGMA journal_mode"))).scalar() == "wal"
        assert (await connection.execute(text("PRAGMA foreign_keys"))).scalar() == 1


@pytest.mark.asyncio
async def test_rollback_journal_vault_converts_in_place_and_keeps_data(tmp_path):
    path = tmp_path / "legacy.db"
    with sqlite3.connect(path) as legacy:
        assert legacy.execute("PRAGMA journal_mode").fetchone()[0] == "delete"
        legacy.execute("CREATE TABLE files (name TEXT)")
        legacy.executemany("INSERT INTO files VALUES (?)", [("a",), ("b",)])
    engine = wal_engine(path)
    async with engine.connect() as connection:
        assert (await connection.execute(text("PRAGMA journal_mode"))).scalar() == "wal"
        assert (await connection.execute(text("SELECT name FROM files ORDER BY name"))).scalars().all() == ["a", "b"]
    await engine.dispose()
    with sqlite3.connect(path) as reopened:
        assert reopened.execute("PRAGMA journal_mode").fetchone()[0] == "wal"


@pytest.mark.asyncio
async def test_read_only_startup_check_reads_a_live_wal_vault(tmp_path):
    from urllib.parse import quote
    path = tmp_path / "live.db"
    engine = wal_engine(path)
    async with engine.begin() as connection:
        await connection.execute(text("CREATE TABLE t (v INTEGER)"))
        await connection.execute(text("INSERT INTO t VALUES (1)"))
    async with engine.connect() as held_open:  # writer still owns the WAL
        await held_open.execute(text("SELECT 1"))
        with sqlite3.connect(f"file:{quote(str(path))}?mode=ro", uri=True) as reader:
            assert reader.execute("SELECT v FROM t").fetchall() == [(1,)]
    await engine.dispose()


@pytest.mark.asyncio
async def test_backup_snapshot_during_writes_is_consistent():
    from database.session import init_db, async_session_factory
    from core.crypto import get_crypto_engine
    from core.disaster_recovery import DisasterRecovery
    from core.vfs import VirtualFileSystem
    await init_db(validate_crypto=False)
    vfs = VirtualFileSystem(get_crypto_engine())
    stop = asyncio.Event()

    async def writer():
        i = 0
        while not stop.is_set():
            async with async_session_factory() as session:
                await vfs.create_directory(session, f"/wal-{i}")
            i += 1
            await asyncio.sleep(0)
        return i

    task = asyncio.create_task(writer())
    recovery = DisasterRecovery()
    try:
        snapshots = []
        for _ in range(5):
            # generate_manifest_data validates the whole tree, as a restore would.
            snapshots.append(await recovery.generate_manifest_data())
            await asyncio.sleep(0.01)
    finally:
        stop.set()
        written = await task
        await recovery.tg_client.close()
    assert written > 0
    counts = [len(s["nodes"]) for s in snapshots]
    assert counts == sorted(counts)
