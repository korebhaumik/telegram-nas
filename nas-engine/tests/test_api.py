import io
import pytest
import pytest_asyncio
from httpx import AsyncClient, ASGITransport
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
from database.models import Base
from database.session import get_db, init_db
from main import app


@pytest_asyncio.fixture
async def test_client():
    # Initialize in-memory DB or test DB
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_maker = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)

    async def override_get_db():
        async with session_maker() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    app.dependency_overrides[get_db] = override_get_db

    # Ensure root node
    async with session_maker() as s:
        from core.crypto import CryptoEngine
        from core.vfs import VirtualFileSystem
        vfs = VirtualFileSystem(CryptoEngine("test_pass"))
        await vfs.create_directory(s, "/")
        await vfs.create_directory(s, "/Inbox")

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        yield client

    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.asyncio
async def test_get_root_and_files(test_client):
    resp = await test_client.get("/api/files?path=/")
    assert resp.status_code == 200
    data = resp.json()
    assert "current" in data
    assert "items" in data
    assert data["current"]["path"] == "/"


@pytest.mark.asyncio
async def test_mkdir_and_list(test_client):
    mkdir_resp = await test_client.post("/api/files/mkdir", json={"path": "/Documents"})
    assert mkdir_resp.status_code == 200
    node = mkdir_resp.json()["node"]
    assert node["name"] == "Documents"
    assert node["path"] == "/Documents"

    list_resp = await test_client.get("/api/files?path=/")
    items = list_resp.json()["items"]
    names = [i["name"] for i in items]
    assert "Documents" in names


@pytest.mark.asyncio
async def test_upload_and_download_file(test_client):
    test_content = b"Zero-Knowledge encrypted content from Mac to Telegram!"
    files = {
        "file": ("secret.txt", io.BytesIO(test_content), "text/plain")
    }
    data = {"parent_path": "/"}

    upload_resp = await test_client.post("/api/files/upload", files=files, data=data)
    assert upload_resp.status_code == 200
    node = upload_resp.json()["node"]
    assert node["name"] == "secret.txt"
    assert node["size"] == len(test_content)
    file_id = node["id"]

    # Test Download (attachment default)
    download_resp = await test_client.get(f"/api/files/download/{file_id}")
    assert download_resp.status_code == 200
    assert download_resp.content == test_content
    assert download_resp.headers["content-disposition"].startswith("attachment")

    # Test Download (inline preview)
    download_inline_resp = await test_client.get(f"/api/files/download/{file_id}?inline=true")
    assert download_inline_resp.status_code == 200
    assert download_inline_resp.content == test_content
    assert download_inline_resp.headers["content-disposition"].startswith("inline")


@pytest.mark.asyncio
async def test_media_streaming_range_request(test_client):
    # Upload a 50KB dummy media file
    media_data = b"M" * (50 * 1024)
    files = {
        "file": ("sample.mp4", io.BytesIO(media_data), "video/mp4")
    }
    upload_resp = await test_client.post("/api/files/upload", files=files, data={"parent_path": "/"})
    file_id = upload_resp.json()["node"]["id"]

    # Request range bytes=100-199
    headers = {"Range": "bytes=100-199"}
    stream_resp = await test_client.get(f"/api/files/stream/{file_id}", headers=headers)
    assert stream_resp.status_code == 206
    assert stream_resp.headers["Content-Range"] == f"bytes 100-199/{len(media_data)}"
    assert len(stream_resp.content) == 100
    assert stream_resp.content == media_data[100:200]


@pytest.mark.asyncio
async def test_system_stats(test_client):
    resp = await test_client.get("/api/system/stats")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "online"
    assert "storage" in data
    assert "cache" in data


@pytest.mark.asyncio
async def test_cors_headers_for_vercel(test_client):
    headers = {
        "Origin": "https://my-frontend.vercel.app",
        "Access-Control-Request-Method": "GET",
    }
    resp = await test_client.options("/api/system/stats", headers=headers)
    assert resp.headers.get("access-control-allow-origin") == "https://my-frontend.vercel.app"


@pytest.mark.asyncio
async def test_webdav_mounted_endpoints(test_client):
    from config import settings
    # Test OPTIONS on /webdav/
    options_resp = await test_client.request(
        "OPTIONS",
        "/webdav/",
        auth=(settings.WEBDAV_USERNAME, settings.WEBDAV_PASSWORD)
    )
    assert options_resp.status_code == 200
    assert "1" in options_resp.headers.get("DAV", "")

    # Test PROPFIND on /webdav/
    propfind_resp = await test_client.request(
        "PROPFIND",
        "/webdav/",
        auth=(settings.WEBDAV_USERNAME, settings.WEBDAV_PASSWORD),
        headers={"Depth": "0"}
    )
    assert propfind_resp.status_code == 207
    assert "multistatus" in propfind_resp.text
    assert "/webdav/" in propfind_resp.text


@pytest.mark.asyncio
async def test_webdav_swallows_os_metadata_files(test_client):
    from config import settings
    # Finder creates AppleDouble file ._sample.txt
    put_resp = await test_client.request(
        "PUT",
        "/webdav/._sample.txt",
        content=b"\x00\x05\x16\x07\x00\x02\x00\x00Mac OS X",
        auth=(settings.WEBDAV_USERNAME, settings.WEBDAV_PASSWORD)
    )
    assert put_resp.status_code in (200, 201, 204)

    # Finder checks ._sample.txt
    propfind_resp = await test_client.request(
        "PROPFIND",
        "/webdav/._sample.txt",
        auth=(settings.WEBDAV_USERNAME, settings.WEBDAV_PASSWORD),
        headers={"Depth": "0"}
    )
    assert propfind_resp.status_code == 207

    # Verify that ._sample.txt was NOT created in the real files list
    list_resp = await test_client.get("/api/files?path=/")
    assert list_resp.status_code == 200
    names = [i["name"] for i in list_resp.json()["items"]]
    assert "._sample.txt" not in names
    assert ".DS_Store" not in names


@pytest.mark.asyncio
async def test_upload_failure_rollback_on_auth_error(test_client, monkeypatch):
    from api.routes_files import tg_client
    from telegram_driver.client import TelegramAuthError

    async def mock_upload_fail(*args, **kwargs):
        raise TelegramAuthError("sendDocument", 401, "Unauthorized")

    monkeypatch.setattr(tg_client, "upload_chunk", mock_upload_fail)

    test_bytes = b"This content should fail to upload and be rolled back."
    files = {
        "file": ("doomed_file.txt", io.BytesIO(test_bytes), "text/plain")
    }
    resp = await test_client.post("/api/files/upload", files=files, data={"parent_path": "/"})
    assert resp.status_code == 502
    assert "Telegram authentication" in resp.json()["detail"]

    # Verify no orphaned node exists in the DB or list_dir
    list_resp = await test_client.get("/api/files?path=/")
    assert list_resp.status_code == 200
    items = [item["name"] for item in list_resp.json()["items"]]
    assert "doomed_file.txt" not in items


@pytest.mark.asyncio
async def test_upload_failure_rollback_on_permission_error(test_client, monkeypatch):
    from api.routes_files import tg_client
    from telegram_driver.client import TelegramPermissionError

    async def mock_upload_perm_fail(*args, **kwargs):
        raise TelegramPermissionError("sendDocument", 400, "chat not found")

    monkeypatch.setattr(tg_client, "upload_chunk", mock_upload_perm_fail)

    test_bytes = b"This content should also fail and rollback."
    files = {
        "file": ("channel_fail.txt", io.BytesIO(test_bytes), "text/plain")
    }
    resp = await test_client.post("/api/files/upload", files=files, data={"parent_path": "/"})
    assert resp.status_code == 502
    assert "Telegram channel error" in resp.json()["detail"]

    # Verify no orphaned node exists
    list_resp = await test_client.get("/api/files?path=/")
    assert list_resp.status_code == 200
    items = [item["name"] for item in list_resp.json()["items"]]
    assert "channel_fail.txt" not in items
