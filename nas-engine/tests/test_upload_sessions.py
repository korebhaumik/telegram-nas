import asyncio
import hashlib
import os
import time

import pytest

from core.upload_sessions import UploadSessionStore
from core.vfs import VFSError

PART = 64 * 1024


@pytest.fixture
def sessions(tmp_path, monkeypatch):
    import api.routes_files as files
    store = UploadSessionStore(tmp_path / "upload-sessions", PART, free_space_margin=0)
    monkeypatch.setattr(files, "upload_sessions", store)
    return store


async def wait_done(client, upload_id):
    for _ in range(200):
        body = (await client.get(f"/api/files/uploads/{upload_id}")).json()
        if body["state"] in ("complete", "failed"):
            return body
        await asyncio.sleep(0.02)
    raise AssertionError("upload never finished publishing")


async def start(client, upload_id, payload, name="big.bin"):
    resp = await client.post("/api/files/uploads", json={"upload_id": upload_id, "filename": name,
                                                       "size": len(payload), "parent_path": "/"})
    assert resp.status_code == 200, resp.text
    return resp.json()


async def put(client, upload_id, offset, data):
    return await client.put(f"/api/files/uploads/{upload_id}?offset={offset}", content=data,
                            headers={"content-type": "application/octet-stream"})


@pytest.mark.asyncio
async def test_parts_under_the_body_limit_publish_an_identical_file(test_client, sessions):
    payload = os.urandom(PART * 3 + 123)
    assert (await start(test_client, "u1", payload))["received"] == 0
    for offset in range(0, len(payload), PART):
        resp = await put(test_client, "u1", offset, payload[offset:offset + PART])
        assert resp.status_code == 200 and resp.json()["received"] == min(offset + PART, len(payload))
    assert (await test_client.post("/api/files/uploads/u1/complete")).status_code == 202
    done = await wait_done(test_client, "u1")
    assert done["state"] == "complete", done
    assert done["node"]["sha256_hash"] == hashlib.sha256(payload).hexdigest()
    download = await test_client.get(f"/api/files/download/{done['node']['id']}")
    assert download.content == payload
    assert not sessions.part_file("u1").exists()


@pytest.mark.asyncio
async def test_interrupted_part_resumes_from_the_bytes_already_received(test_client, sessions):
    payload = os.urandom(PART * 2)
    await start(test_client, "u2", payload)

    async def dropped_connection():
        yield payload[:1000]
        raise ConnectionResetError("client went away")
    with pytest.raises(ConnectionResetError):
        await sessions.append("u2", 0, dropped_connection())
    status = (await test_client.get("/api/files/uploads/u2")).json()
    assert status["received"] == 1000

    stale = await put(test_client, "u2", 0, payload[:PART])
    assert stale.status_code == 409 and "resume at 1000" in stale.json()["detail"]
    assert (await put(test_client, "u2", 1000, payload[1000:PART])).json()["received"] == PART
    assert (await put(test_client, "u2", PART, payload[PART:])).json()["received"] == len(payload)
    await test_client.post("/api/files/uploads/u2/complete")
    done = await wait_done(test_client, "u2")
    assert done["node"]["sha256_hash"] == hashlib.sha256(payload).hexdigest()


@pytest.mark.asyncio
async def test_oversized_or_extra_parts_are_rejected_without_moving_the_resume_point(test_client, sessions):
    payload = os.urandom(PART * 3)
    await start(test_client, "u3", payload)
    assert (await put(test_client, "u3", 0, payload[:PART + 1])).status_code == 413
    assert (await test_client.get("/api/files/uploads/u3")).json()["received"] == 0
    early = await test_client.post("/api/files/uploads/u3/complete")
    assert early.status_code == 409


@pytest.mark.asyncio
async def test_cancel_and_expiry_remove_staged_data(test_client, sessions):
    payload = os.urandom(PART)
    await start(test_client, "u4", payload)
    await put(test_client, "u4", 0, payload[:100])
    assert (await test_client.delete("/api/files/uploads/u4")).status_code == 200
    assert (await test_client.get("/api/files/uploads/u4")).status_code == 404
    assert not sessions.part_file("u4").exists()

    await start(test_client, "u5", payload)
    await start(test_client, "u6", payload)
    old = time.time() - 2 * 3600
    os.utime(sessions.root / "u5.json", (old, old))
    assert await sessions.expire(3600) == ["u5"]
    assert not sessions.part_file("u5").exists()
    assert (await test_client.get("/api/files/uploads/u6")).status_code == 200


@pytest.mark.asyncio
async def test_session_ids_and_names_are_validated(test_client, sessions):
    bad_id = await test_client.post("/api/files/uploads", json={"upload_id": "../etc", "filename": "a", "size": 1})
    assert bad_id.status_code == 400
    bad_name = await test_client.post("/api/files/uploads", json={"upload_id": "ok", "filename": "a/b", "size": 1})
    assert bad_name.status_code >= 400
    await start(test_client, "dup", b"x")
    again = await test_client.post("/api/files/uploads", json={"upload_id": "dup", "filename": "a", "size": 1})
    assert again.status_code == 409
    with pytest.raises(VFSError):
        sessions.part_file("a/b")
