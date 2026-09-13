import os
from pathlib import Path
from typing import AsyncGenerator
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker
from sqlalchemy import select
from config import settings
from database.models import Base, FileNode, SystemMetadata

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


async def init_db():
    """Initializes the database schema and ensures the root folder exists."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    async with async_session_factory() as session:
        # Check if root node '/' exists
        result = await session.execute(select(FileNode).where(FileNode.path == "/"))
        root_node = result.scalar_one_or_none()
        if not root_node:
            root_node = FileNode(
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

        await session.commit()


async def close_db():
    """Cleanly disposes of the SQLAlchemy async engine and closes all connection pools."""
    await engine.dispose()
