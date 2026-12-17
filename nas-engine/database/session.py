import os
from pathlib import Path
from typing import AsyncGenerator
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker
from sqlalchemy import select, event, text
from config import settings
from database.identity import allocate_node_id
from database.models import Base, FileNode, FileChunk, BackupReference, RemoteCleanup, UploadJob, SystemMetadata

# Ensure data directory exists
db_url = settings.DATABASE_URL
if db_url.startswith("sqlite+aiosqlite:///"):
    db_path = Path(db_url.replace("sqlite+aiosqlite:///", "")).resolve()
    db_path.parent.mkdir(parents=True, exist_ok=True)

engine = create_async_engine(
    settings.DATABASE_URL,
    echo=False,
    future=True,
)

def configure_sqlite_connection(connection):
    """Per-connection SQLite settings.

    WAL lets readers (listings, downloads, backups) run while an upload commits.
    The mode is persistent, so an existing rollback-journal vault converts in
    place on first open. synchronous stays at its FULL default so a committed
    upload survives power loss, not just a process crash.
    """
    cursor = connection.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.execute("PRAGMA busy_timeout=10000")
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.close()


@event.listens_for(engine.sync_engine, "connect")
def configure_sqlite(connection, _):
    if engine.dialect.name == "sqlite":
        configure_sqlite_connection(connection)


async_session_factory = async_sessionmaker(
    bind=engine,
    class_=AsyncSession,
    expire_on_commit=False,
    autocommit=False,
    autoflush=False,
)


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with async_session_factory() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise
        finally:
            await session.close()


async def init_db(*, validate_crypto=True):
    """Initializes the database schema and ensures the root folder exists."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        # Additive migration for existing vaults; never drop existing data.
        if engine.dialect.name == "sqlite":
            columns = {row[1] for row in (await conn.execute(text("PRAGMA table_info(file_nodes)"))).all()}
            for name, ddl in {
                "revision": "INTEGER NOT NULL DEFAULT 0",
                "chunks_count": "INTEGER NOT NULL DEFAULT 0",
                "original_path": "VARCHAR(1024)",
                "trash_origin": "VARCHAR(64)",
            }.items():
                if name not in columns:
                    await conn.execute(text(f"ALTER TABLE file_nodes ADD COLUMN {name} {ddl}"))
            job_columns = {row[1] for row in (await conn.execute(text("PRAGMA table_info(upload_jobs)"))).all()}
            if "expected_parent_id" not in job_columns:
                await conn.execute(text("ALTER TABLE upload_jobs ADD COLUMN expected_parent_id INTEGER"))
            chunk_columns = {row[1] for row in (await conn.execute(text("PRAGMA table_info(file_chunks)"))).all()}
            if "format_version" not in chunk_columns:
                await conn.execute(text("ALTER TABLE file_chunks ADD COLUMN format_version INTEGER NOT NULL DEFAULT 1"))
            cleanup_columns = {row[1] for row in (await conn.execute(text("PRAGMA table_info(remote_cleanup)"))).all()}
            if "next_attempt_at" not in cleanup_columns:
                await conn.execute(text("ALTER TABLE remote_cleanup ADD COLUMN next_attempt_at DATETIME"))

    async with async_session_factory() as session:
        # Check if root node '/' exists
        result = await session.execute(select(FileNode).where(FileNode.path == "/"))
        root_node = result.scalar_one_or_none()
        if not root_node:
            root_node = FileNode(
                id=await allocate_node_id(session),
                parent_id=None,
                name="",
                path="/",
                is_directory=True,
                size=0,
                mime_type="inode/directory",
                is_trash=False,
            )
            session.add(root_node)

        # Check if /Inbox exists
        result = await session.execute(select(FileNode).where(FileNode.path == "/Inbox"))
        inbox_node = result.scalar_one_or_none()
        if not inbox_node:
            # We need root_node id
            await session.flush()
            inbox_node = FileNode(
                id=await allocate_node_id(session),
                parent_id=root_node.id,
                name="Inbox",
                path="/Inbox",
                is_directory=True,
                size=0,
                mime_type="inode/directory",
                is_trash=False,
            )
            session.add(inbox_node)

        # Synchronize persistent encryption salt in system_metadata
        from core.crypto import get_persistent_salt
        salt_hex = get_persistent_salt().hex()
        result = await session.execute(select(SystemMetadata).where(SystemMetadata.key == "encryption_salt"))
        salt_meta = result.scalar_one_or_none()
        if not salt_meta:
            salt_meta = SystemMetadata(key="encryption_salt", value=salt_hex)
            session.add(salt_meta)
        elif salt_meta.value != salt_hex:
            salt_meta.value = salt_hex

        from core.crypto import get_crypto_engine
        crypto = get_crypto_engine()
        import json
        params = json.dumps({"mode": crypto.mode, "iterations": crypto.pbkdf2_iterations, "salt": crypto.salt_hex}, sort_keys=True)
        crypto_meta = await session.get(SystemMetadata, "crypto_parameters")
        if not validate_crypto:
            await session.commit()
            return
        if crypto_meta and crypto_meta.value != params:
            raise RuntimeError("Vault cryptographic parameters changed. Restore the original salt/mode/KDF settings; do not overwrite the vault.")
        if not crypto_meta:
            session.add(SystemMetadata(key="crypto_parameters", value=params))
        identity = json.dumps(settings.storage_identity, sort_keys=True)
        binding = await session.get(SystemMetadata, "storage_identity")
        has_remote = (await session.scalar(select(FileChunk.id).limit(1)) is not None
                      or await session.scalar(select(BackupReference.tg_file_id).limit(1)) is not None
                      or await session.scalar(select(RemoteCleanup.id).limit(1)) is not None
                      or await session.scalar(select(UploadJob.id).where(UploadJob.status != "complete", UploadJob.manifest != "[]").limit(1)) is not None)
        if has_remote and not settings.TELEGRAM_MOCK_MODE and settings.storage_identity["bot_id"] is None:
            raise RuntimeError("Configure the original Telegram bot token before binding this vault")
        if binding and binding.value != identity and has_remote:
            raise RuntimeError("Telegram bot/channel identity changed; restore original configuration to avoid deleting unrelated channel messages")
        if not binding and has_remote and not settings.TELEGRAM_MOCK_MODE and not settings.CONFIRM_LEGACY_STORAGE_IDENTITY:
            raise RuntimeError("Verify the original bot and channel for this legacy vault, then set CONFIRM_LEGACY_STORAGE_IDENTITY=true for the upgrade")
        if not binding:
            session.add(SystemMetadata(key="storage_identity", value=identity))
        else:
            binding.value = identity
        key_check = await session.get(SystemMetadata, "key_check")
        if key_check:
            try:
                crypto.verify_password_check(key_check.value)
                if not key_check.value.startswith("v2:"):
                    key_check.value = crypto.make_password_check()
            except Exception as exc:
                raise RuntimeError("NAS_MASTER_PASSWORD does not unlock this vault") from exc
        else:
            sample = await session.scalar(select(FileNode).where(FileNode.encrypted_cek.is_not(None), FileNode.encrypted_cek != b"").limit(1))
            if sample:
                try:
                    crypto.unwrap_file_key(sample.encrypted_cek, sample.cek_iv)
                except Exception as exc:
                    raise RuntimeError("NAS_MASTER_PASSWORD does not unlock existing files") from exc
            session.add(SystemMetadata(key="key_check", value=crypto.make_password_check()))
        await session.commit()


async def close_db():
    """Cleanly disposes of the SQLAlchemy async engine and closes all connection pools."""
    await engine.dispose()
