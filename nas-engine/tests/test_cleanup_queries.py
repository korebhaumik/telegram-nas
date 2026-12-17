import json
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import event, select

from database.models import ReadLease, RemoteCleanup, UploadJob


@pytest.mark.asyncio
async def test_cleanup_reads_leases_and_staged_uploads_once_per_pass(vault, monkeypatch):
    deleted = []
    async def delete_blob(file_id, message_id):
        deleted.append(file_id)
        return True
    monkeypatch.setattr(vault.tg, "delete_blob", delete_blob)
    later = datetime.now(timezone.utc) + timedelta(hours=1)
    async with vault.sessions() as session:
        session.add_all(RemoteCleanup(tg_file_id=f"blob{i}", tg_message_id=i) for i in range(100))
        # 50 leases; ten of them protect blob0..blob9.
        session.add_all(ReadLease(id=f"lease{i}", blobs=json.dumps([f"blob{i}"] if i < 10 else [f"other{i}"]),
                                  expires_at=later) for i in range(50))
        session.add(UploadJob(id="staging", target_path="/x", encrypted_cek=b"k", cek_iv=b"i", mime_type="a/b",
                              manifest=json.dumps([{"tg_file_id": f"blob{i}"} for i in range(10, 15)])))
        await session.commit()

    statements = []
    def record(conn, cursor, statement, *args):
        statements.append(statement)
    event.listen(vault.engine.sync_engine, "before_cursor_execute", record)
    try:
        await vault.service.cleanup(limit=200)
    finally:
        event.remove(vault.engine.sync_engine, "before_cursor_execute", record)

    lease_reads = [s for s in statements if s.lstrip().upper().startswith("SELECT") and "FROM read_leases" in s]
    staged_reads = [s for s in statements if s.lstrip().upper().startswith("SELECT") and "FROM upload_jobs" in s]
    assert len(lease_reads) == 1 and len(staged_reads) == 1

    async with vault.sessions() as session:
        remaining = set((await session.scalars(select(RemoteCleanup.tg_file_id))).all())
    # Leased blobs stay queued for a later retry; staged ones leave the queue without remote deletion.
    assert remaining == {f"blob{i}" for i in range(10)}
    assert set(deleted) == {f"blob{i}" for i in range(15, 100)}
