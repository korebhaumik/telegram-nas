import asyncio
import logging
import os
import sys
import threading
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

try:
    from a2wsgi import WSGIMiddleware
except ImportError:
    from starlette.middleware.wsgi import WSGIMiddleware

from config import settings
from database.session import init_db, close_db
from api.routes_files import router as files_router
from api.routes_system import router as system_router
from telegram_driver.bot import create_bot_dispatcher
from telegram_driver.client import TelegramStorageClient, TelegramAuthError, TelegramAPIError
from watcher.sync_daemon import LocalSyncDaemon
from webdav_server.provider import get_webdav_app, start_webdav_server, stop_webdav_server

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("telegram_nas")

BASE_DIR = Path(__file__).resolve().parent
sync_daemon_task = None
bot_polling_task = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    global sync_daemon_task, bot_polling_task
    bot = None
    dp = None

    # 1. Initialize SQLite Database and Root Folders
    logger.info("Initializing Telegram-NAS Database...")
    await init_db()

    # 2. Start WebDAV Server (if enabled)
    if settings.WEBDAV_ENABLED:
        if settings.WEBDAV_STANDALONE_PORT:
            try:
                dav_thread = threading.Thread(
                    target=start_webdav_server,
                    kwargs={"host": "127.0.0.1", "port": settings.WEBDAV_PORT},
                    daemon=True,
                    name="WebDAVServerThread",
                )
                dav_thread.start()
                logger.info("Standalone WebDAV mounted on http://127.0.0.1:%s", settings.WEBDAV_PORT)
            except Exception as e:
                logger.error("Failed to start standalone WebDAV server: %s", e)
        else:
            logger.info("WebDAV integrated into FastAPI at path: %s", settings.WEBDAV_MOUNT_PATH)

    # 3. Start Local Synced Folder Watcher (if enabled)
    if settings.WATCHER_ENABLED:
        logger.info("Starting background Local Folder Watcher on %s", settings.SYNC_FOLDER_PATH)
        daemon = LocalSyncDaemon()
        sync_daemon_task = asyncio.create_task(daemon.start())

    # 4. Telegram Client Health Check & Bot Polling
    tg_client = TelegramStorageClient()
    telegram_online = False
    try:
        await tg_client.verify_credentials()
        telegram_online = True
    except TelegramAuthError:
        logger.critical(
            "\n" + "=" * 70 + "\n"
            "🛑 CRITICAL: TELEGRAM BOT AUTHENTICATION FAILED!\n"
            "TELEGRAM_BOT_TOKEN is invalid or revoked. Telegram storage chunk uploads\n"
            "and bot features will not function until updated in .env and verified.\n"
            + "=" * 70
        )
    except TelegramAPIError as e:
        logger.warning(
            "\n" + "=" * 70 + "\n"
            "⚠️ WARNING: TELEGRAM API ISSUE: %s\n"
            "Check network connectivity and Telegram channel configuration.\n"
            + "=" * 70,
            e,
        )
    except Exception as e:
        logger.warning("Telegram health check encountered an issue: %s", e)

    if telegram_online:
        bot, dp = create_bot_dispatcher()
        if bot:
            logger.info("Starting Telegram Bot Polling...")
            bot_polling_task = asyncio.create_task(dp.start_polling(bot, handle_signals=False))
    else:
        logger.warning("Telegram Bot Polling skipped due to unverified Telegram credentials.")

    logger.info("🛡️ Telegram-NAS is fully online!")
    logger.info("👉 Web Dashboard / API: http://%s:%s", settings.SERVER_HOST, settings.resolved_server_port)
    if settings.WEBDAV_ENABLED:
        if settings.WEBDAV_STANDALONE_PORT:
            logger.info("👉 macOS Finder WebDAV: http://127.0.0.1:%s", settings.WEBDAV_PORT)
        else:
            logger.info("👉 macOS Finder WebDAV: http://%s:%s%s", settings.SERVER_HOST, settings.resolved_server_port, settings.WEBDAV_MOUNT_PATH)

    yield

    # Graceful Teardown
    logger.info("Initiating graceful Telegram-NAS teardown...")

    # Stop WebDAV server thread (if running standalone)
    if settings.WEBDAV_ENABLED and settings.WEBDAV_STANDALONE_PORT:
        try:
            stop_webdav_server()
        except Exception as e:
            logger.warning("Error stopping WebDAV server: %s", e)

    # Stop Telegram Bot polling
    if bot and dp:
        try:
            logger.info("Stopping Telegram Bot polling...")
            await asyncio.wait_for(dp.stop_polling(), timeout=2.0)
        except Exception as e:
            logger.warning("Error stopping Telegram Bot polling: %s", e)

    # Cancel & await background polling task
    if bot_polling_task and not bot_polling_task.done():
        bot_polling_task.cancel()
        try:
            await asyncio.wait_for(bot_polling_task, timeout=2.0)
        except (asyncio.CancelledError, asyncio.TimeoutError):
            pass

    # Close Telegram Bot HTTP session
    if bot:
        try:
            await asyncio.wait_for(bot.session.close(), timeout=2.0)
        except Exception as e:
            logger.warning("Error closing bot session: %s", e)

    # Cancel & await local sync daemon
    if sync_daemon_task and not sync_daemon_task.done():
        sync_daemon_task.cancel()
        try:
            await asyncio.wait_for(sync_daemon_task, timeout=2.0)
        except (asyncio.CancelledError, asyncio.TimeoutError):
            pass

    # Close SQLite database engine and connection pools
    try:
        logger.info("Closing SQLite database connection pool...")
        await close_db()
    except Exception as e:
        logger.warning("Error closing database connections: %s", e)

    logger.info("✅ Telegram-NAS graceful shutdown complete.")


from fastapi.middleware.cors import CORSMiddleware

# Initialize FastAPI app
app = FastAPI(
    title="Telegram-NAS",
    description="Zero-Knowledge Encrypted Cloud Storage & WebNAS backed by Telegram",
    version="1.0.0",
    lifespan=lifespan,
)

# Enable CORS for dedicated frontend (localhost:3000, Vercel, etc.)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_origin_regex=settings.CORS_ORIGIN_REGEX,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Range", "Accept-Ranges", "Content-Length", "Content-Disposition"],
)

# Mount WebDAV directly on FastAPI under WEBDAV_MOUNT_PATH
if settings.WEBDAV_ENABLED:
    dav_app = get_webdav_app(mount_path=settings.WEBDAV_MOUNT_PATH)
    app.mount(settings.WEBDAV_MOUNT_PATH, WSGIMiddleware(dav_app))

# Mount Next.js static export if present
frontend_out_dir = BASE_DIR.parent / "frontend" / "out"
if not frontend_out_dir.exists():
    frontend_out_dir = BASE_DIR / "frontend" / "out"
if frontend_out_dir.exists():
    app.mount("/_next", StaticFiles(directory=str(frontend_out_dir / "_next")), name="next_static")

# Mount API Routers
app.include_router(files_router)
app.include_router(system_router)


@app.get("/", include_in_schema=False)
async def serve_index():
    index_file = frontend_out_dir / "index.html"
    if frontend_out_dir.exists() and index_file.exists():
        return FileResponse(str(index_file))
    return {
        "status": "online",
        "service": "Telegram-NAS API",
        "message": "Frontend static export not found. Access Next.js frontend dev server at http://localhost:3000 or build static export with 'cd frontend && bun run build:export'.",
    }


@app.get("/inbox", include_in_schema=False)
async def serve_inbox():
    inbox_file = frontend_out_dir / "inbox.html"
    if frontend_out_dir.exists() and inbox_file.exists():
        return FileResponse(str(inbox_file))
    return await serve_index()


@app.get("/trash", include_in_schema=False)
async def serve_trash():
    trash_file = frontend_out_dir / "trash.html"
    if frontend_out_dir.exists() and trash_file.exists():
        return FileResponse(str(trash_file))
    return await serve_index()


@app.get("/system", include_in_schema=False)
async def serve_system():
    system_file = frontend_out_dir / "system.html"
    if frontend_out_dir.exists() and system_file.exists():
        return FileResponse(str(system_file))
    return await serve_index()


def run_cli():
    """CLI handler for running server or disaster recovery tools."""
    if len(sys.argv) > 1 and sys.argv[1] == "backup":
        from core.disaster_recovery import DisasterRecovery

        async def _do_backup():
            dr = DisasterRecovery()
            file_id, msg_id = await dr.backup_to_telegram()
            print(f"✅ Backup created! Telegram File ID: {file_id}, Message ID: {msg_id}")

        asyncio.run(_do_backup())
        return

    if len(sys.argv) > 2 and sys.argv[1] == "restore":
        from core.disaster_recovery import DisasterRecovery
        backup_path = Path(sys.argv[2])
        if not backup_path.exists():
            print(f"❌ File not found: {backup_path}")
            return

        async def _do_restore():
            dr = DisasterRecovery()
            payload = backup_path.read_bytes()
            await dr.restore_from_payload(payload)
            print("✅ Restore completed successfully!")

        asyncio.run(_do_restore())
        return

    # Default: Run WebNAS server
    uvicorn.run(
        "main:app",
        host=settings.SERVER_HOST,
        port=settings.resolved_server_port,
        reload=False,
    )


if __name__ == "__main__":
    run_cli()
