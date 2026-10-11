import time
import asyncio
from fastapi import APIRouter, Depends, Request, Response, HTTPException
from sqlalchemy import text, select, func
from database.models import FileChunk
from sqlalchemy.ext.asyncio import AsyncSession
from database.session import get_db
from core.crypto import CryptoEngine, get_crypto_engine
from core.vfs import VirtualFileSystem
from core.cache import ChunkCacheManager
from config import settings

router = APIRouter(prefix="/api/system", tags=["system"])

START_TIME = time.time()
crypto = get_crypto_engine()
vfs = VirtualFileSystem(crypto)
cache_mgr = ChunkCacheManager()


@router.get("/stats")
async def get_stats(request: Request, db: AsyncSession = Depends(get_db)):
    storage_stats = await vfs.get_storage_stats(db)
    cache_stats = await asyncio.to_thread(cache_mgr.get_stats)
    uptime_seconds = int(time.time() - START_TIME)
    oversized = await db.scalar(select(func.count(FileChunk.id)).where(FileChunk.encrypted_size > 20_000_000)) or 0

    return {
        "status": "online" if getattr(request.app.state, "telegram_online", settings.TELEGRAM_MOCK_MODE) and not oversized and not getattr(request.app.state, "maintenance_error", None) else "degraded",
        "uptime_seconds": uptime_seconds,
        "storage": storage_stats,
        "cache": cache_stats,
        "config": {
            "chunk_size_mb": settings.chunk_size_bytes // (1024 * 1024),
            "encryption_mode": crypto.mode,
            "pbkdf2_iterations": crypto.pbkdf2_iterations,
            "mock_storage": settings.TELEGRAM_MOCK_MODE,
            "legacy_oversized_chunks": oversized,
            "maintenance_error": getattr(request.app.state, "maintenance_error", None),
            "webdav_url": (f"http://127.0.0.1:{settings.WEBDAV_PORT}" if settings.WEBDAV_STANDALONE_PORT else settings.WEBDAV_MOUNT_PATH) if settings.WEBDAV_ENABLED else None,
            "webdav_enabled": settings.WEBDAV_ENABLED,
            "webdav_port": settings.WEBDAV_PORT,
            "webdav_mount_path": settings.WEBDAV_MOUNT_PATH,
            "webdav_standalone_port": settings.WEBDAV_STANDALONE_PORT,
            "watcher_enabled": settings.WATCHER_ENABLED,
            "sync_folder": settings.SYNC_FOLDER_PATH,
        }
    }


@router.post("/cache/clear")
async def clear_cache(db: AsyncSession = Depends(get_db)):
    if settings.TELEGRAM_API_BASE_URL.rstrip("/") == "https://api.telegram.org" and await db.scalar(select(FileChunk.id).where(FileChunk.encrypted_size > 20_000_000).limit(1)):
        raise HTTPException(409, "Legacy oversized chunks exist. Preserve the cache and run offline audit/rechunk before clearing it.")
    await asyncio.to_thread(cache_mgr.clear)
    return {"status": "success", "message": "Chunk cache cleared"}


@router.get("/health")
async def health(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    await db.execute(text("SELECT 1"))
    online = getattr(request.app.state, "telegram_online", settings.TELEGRAM_MOCK_MODE)
    if not online:
        response.status_code = 503
    return {"status": "ok" if online else "degraded", "service": "telegram-nas", "telegram": online}
