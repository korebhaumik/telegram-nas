import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
from database.models import Base
from core.crypto import CryptoEngine
from core.vfs import VirtualFileSystem


@pytest_asyncio.fixture
async def vfs_test_session():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_maker = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)
    async with session_maker() as session:
        yield session

    await engine.dispose()


@pytest.mark.asyncio
async def test_vfs_directory_creation_and_listing(vfs_test_session):
    crypto = CryptoEngine("test_secret")
    vfs = VirtualFileSystem(crypto)

    root = await vfs.create_directory(vfs_test_session, "/")
    assert root.path == "/"

    doc_dir = await vfs.create_directory(vfs_test_session, "/Documents/Work")
    assert doc_dir.path == "/Documents/Work"
    assert doc_dir.name == "Work"

    # Listing /Documents
    children = await vfs.list_directory(vfs_test_session, path="/Documents")
    assert len(children) == 1
    assert children[0].name == "Work"
    assert children[0].is_directory is True


@pytest.mark.asyncio
async def test_vfs_file_creation_and_chunks(vfs_test_session):
    crypto = CryptoEngine("test_secret")
    vfs = VirtualFileSystem(crypto)

    file_key = CryptoEngine.generate_file_key()
    file_node = await vfs.create_file_node(
        vfs_test_session,
        parent_path="/Documents",
        filename="report.pdf",
        size=1024,
        mime_type="application/pdf",
        sha256_hash="dummyhash",
        file_key=file_key,
    )

    assert file_node.name == "report.pdf"
    assert file_node.path == "/Documents/report.pdf"
    assert file_node.encrypted_cek is not None

    # Add chunks
    chunk = await vfs.add_chunk_record(
        vfs_test_session,
        node_id=file_node.id,
        chunk_index=0,
        tg_file_id="tg_file_123",
        tg_message_id=456,
        plaintext_size=1024,
        encrypted_size=1052,
        iv=b"0" * 12,
        tag=b"1" * 16,
        sha256_hash="dummyhash",
    )

    loaded_node = await vfs.get_node_by_id(vfs_test_session, file_node.id)
    assert len(loaded_node.chunks) == 1
    assert loaded_node.chunks[0].tg_file_id == "tg_file_123"


@pytest.mark.asyncio
async def test_vfs_trash_and_restore(vfs_test_session):
    crypto = CryptoEngine("test_secret")
    vfs = VirtualFileSystem(crypto)

    file_node = await vfs.create_file_node(
        vfs_test_session,
        parent_path="/Inbox",
        filename="photo.jpg",
        size=500,
    )

    # Soft delete (trash)
    await vfs.delete_node(vfs_test_session, file_node.id, permanent=False)
    in_dir = await vfs.list_directory(vfs_test_session, path="/Inbox", include_trash=False)
    assert len(in_dir) == 0

    trashed = await vfs.search_nodes(vfs_test_session, "photo", is_trash=True)
    assert len(trashed) == 1

    # Restore
    await vfs.restore_from_trash(vfs_test_session, file_node.id)
    restored = await vfs.list_directory(vfs_test_session, path="/Inbox", include_trash=False)
    assert len(restored) == 1
