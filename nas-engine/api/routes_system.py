import time
from fastapi import APIRouter, Depends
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
async def get_stats(db: AsyncSession = Depends(get_db)):
    storage_stats = await vfs.get_storage_stats(db)
    cache_stats = cache_mgr.get_stats()
    uptime_seconds = int(time.time() - START_TIME)

    return {
        "status": "online",
        "uptime_seconds": uptime_seconds,
        "storage": storage_stats,
        "cache": cache_stats,
        "config": {
            "chunk_size_mb": settings.CHUNK_SIZE_MB,
            "webdav_enabled": settings.WEBDAV_ENABLED,
            "webdav_port": settings.WEBDAV_PORT,
            "webdav_mount_path": settings.WEBDAV_MOUNT_PATH,
            "webdav_standalone_port": settings.WEBDAV_STANDALONE_PORT,
            "watcher_enabled": settings.WATCHER_ENABLED,
            "sync_folder": settings.SYNC_FOLDER_PATH,
        }
    }


@router.post("/cache/clear")
async def clear_cache():
    cache_mgr.clear()
    return {"status": "success", "message": "Chunk cache cleared"}


@router.get("/health")
async def health():
    return {"status": "ok", "service": "telegram-nas"}
