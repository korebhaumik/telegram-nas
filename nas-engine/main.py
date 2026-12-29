import asyncio
import logging
import os
import sys
import threading
from contextlib import asynccontextmanager
from pathlib import Path

from core.memory import tune_allocator, release_free_memory

# Before the heavy imports and first large buffers, so they follow the tuned policy.
tune_allocator()

import uvicorn
from fastapi import FastAPI, Depends, Request, HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy.exc import IntegrityError
from api.auth import require_auth, basic, reset_sessions, router as auth_router
from api.throttle import web_logins, webdav_logins
from core.vfs import VFSError
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

try:
    from a2wsgi import WSGIMiddleware
except ImportError:
    from starlette.middleware.wsgi import WSGIMiddleware

from config import settings
from database.session import init_db, close_db, async_session_factory
from api.routes_files import router as files_router
from api.routes_system import router as system_router
from telegram_driver.client import TelegramStorageClient, TelegramAuthError, TelegramAPIError
from watcher.sync_daemon import LocalSyncDaemon
from webdav_server.provider import get_webdav_app, start_webdav_server, stop_webdav_server, set_async_loop, close_providers

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("telegram_nas")
# HTTP libraries log complete Telegram URLs (including tokens) at INFO.
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)


class SecretRedaction(logging.Filter):
    @staticmethod
    def redact(message):
        import re
        message = re.sub(r"([?&]access_token=)[^&\s\"]+", r"\1[redacted]", message)
        message = re.sub(r"/bot[0-9]+:[A-Za-z0-9_-]+/", "/bot[redacted]/", message)
        return message

    def filter(self, record):
        if record.name == "uvicorn.access" and isinstance(record.args, tuple):
            record.args = tuple(self.redact(value) if isinstance(value, str) else value for value in record.args)
        else:
            record.msg, record.args = self.redact(record.getMessage()), ()
        return True


class RedactingFormatter(logging.Formatter):
    def format(self, record):
        return SecretRedaction.redact(super().format(record))


class RedactingDefaultFormatter(uvicorn.logging.DefaultFormatter):
    def format(self, record):
        return SecretRedaction.redact(super().format(record))


class RedactingAccessFormatter(uvicorn.logging.AccessFormatter):
    def format(self, record):
        return SecretRedaction.redact(super().format(record))


for handler in logging.getLogger().handlers:
    handler.addFilter(SecretRedaction())
    handler.setFormatter(RedactingFormatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s"))
class WrappedRedactingFormatter(logging.Formatter):
    def __init__(self, wrapped):
        super().__init__()
        self.wrapped = wrapped

    def format(self, record):
        return SecretRedaction.redact(self.wrapped.format(record))


for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
    target = logging.getLogger(name)
    target.addFilter(SecretRedaction())
    for handler in target.handlers:
        if handler.formatter and not isinstance(handler.formatter, WrappedRedactingFormatter):
            handler.setFormatter(WrappedRedactingFormatter(handler.formatter))

BASE_DIR = Path(__file__).resolve().parent
sync_daemon_task = None
bot_polling_task = None


@asynccontextmanager
async def engine_lifespan(app: FastAPI):
    global sync_daemon_task, bot_polling_task
    bot = None

    if settings.SERVER_HOST not in ("127.0.0.1", "localhost", "::1") and not settings.WEB_AUTH_ENABLED:
        raise RuntimeError("Network exposure requires web authentication")
    if not settings.TELEGRAM_MOCK_MODE:
        def unsafe(secret):
            return len(secret) < 12 or secret in ("adminpassword", "naspassword", "default_master_password_please_change") or "change_this" in secret
        if unsafe(settings.NAS_MASTER_PASSWORD):
            from core.startup import existing_vault_unlocks
            from core.crypto import get_crypto_engine
            if not existing_vault_unlocks(get_crypto_engine(), settings):
                raise RuntimeError("A new vault requires a unique NAS_MASTER_PASSWORD of at least 12 characters. For an existing vault, retain the original password and verify its keys; do not simply replace it.")
            logger.warning("Existing vault uses a weak/template master password. Keeping its verified original key for compatibility; do not change NAS_MASTER_PASSWORD without a key-rotation migration.")
        if settings.WEB_AUTH_ENABLED and unsafe(settings.WEB_PASSWORD):
            raise RuntimeError("Set a unique WEB_PASSWORD of at least 12 characters, even on loopback (proxies may expose it)")
        if settings.WEBDAV_ENABLED and unsafe(settings.WEBDAV_PASSWORD):
            raise RuntimeError("Set a unique WEBDAV_PASSWORD of at least 12 characters")
    if not settings.WEB_AUTH_ENABLED:
        logger.warning("Web authentication explicitly disabled; do not expose this API through a proxy")
    reset_sessions()
    set_async_loop(asyncio.get_running_loop())
    from api.routes_files import service, tg_client as storage_client, crypto_engine, cache_mgr
    from core.uploads import UploadService
    maintenance_service = UploadService(crypto_engine, storage_client, cache_mgr, async_session_factory)
    app.state.telegram_online = False
    # 1. Initialize SQLite Database and Root Folders
    logger.info("Initializing Telegram-NAS Database...")
    await init_db()
    await maintenance_service.reconcile()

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

    if telegram_online and settings.bot_enabled:
        from telegram_driver.bot import NasBot
        bot = NasBot()
        logger.info("Starting Telegram Bot Polling...")
        bot_polling_task = asyncio.create_task(bot.run())
    elif not telegram_online:
        logger.warning("Telegram Bot Polling skipped due to unverified Telegram credentials.")

    app.state.telegram_online = telegram_online
    async def maintain():
        from core.disaster_recovery import DisasterRecovery
        next_backup = asyncio.get_running_loop().time() + settings.BACKUP_INTERVAL_HOURS * 3600
        while True:
            try:
                await tg_client.verify_credentials()
                app.state.telegram_online = True
            except Exception as exc:
                logger.warning("Telegram dependency check failed: %s", exc)
                app.state.telegram_online = False
            try:
                await maintenance_service.cleanup()
                from api.routes_files import upload_sessions, publishing_tasks
                await upload_sessions.expire(settings.UPLOAD_SESSION_TTL_HOURS * 3600, active=set(publishing_tasks))
                if settings.BACKUP_INTERVAL_HOURS > 0 and asyncio.get_running_loop().time() >= next_backup:
                    next_backup = asyncio.get_running_loop().time() + settings.BACKUP_INTERVAL_HOURS * 3600
                    await DisasterRecovery().backup_to_telegram()
                app.state.maintenance_error = None
            except Exception as exc:
                logger.warning("Maintenance failed: %s", exc)
                app.state.maintenance_error = type(exc).__name__
            release_free_memory()
            await asyncio.sleep(60)
    maintenance_task = asyncio.create_task(maintain())
    logger.info("Telegram-NAS API ready (Telegram available: %s)", telegram_online)
    logger.info("👉 Web Dashboard / API: http://%s:%s", settings.SERVER_HOST, settings.resolved_server_port)
    if settings.WEBDAV_ENABLED:
        if settings.WEBDAV_STANDALONE_PORT:
            logger.info("👉 macOS Finder WebDAV: http://127.0.0.1:%s", settings.WEBDAV_PORT)
        else:
            logger.info("👉 macOS Finder WebDAV: http://%s:%s%s", settings.SERVER_HOST, settings.resolved_server_port, settings.WEBDAV_MOUNT_PATH)

    yield

    # Graceful Teardown
    logger.info("Initiating graceful Telegram-NAS teardown...")

    maintenance_task.cancel()
    try:
        await maintenance_task
    except asyncio.CancelledError:
        pass
    # Stop WebDAV server thread (if running standalone)
    if settings.WEBDAV_ENABLED and settings.WEBDAV_STANDALONE_PORT:
        try:
            await asyncio.to_thread(stop_webdav_server)
        except Exception as e:
            logger.warning("Error stopping WebDAV server: %s", e)

    # Cancel & await background polling task
    if bot_polling_task and not bot_polling_task.done():
        bot_polling_task.cancel()
        try:
            await asyncio.wait_for(bot_polling_task, timeout=2.0)
        except (asyncio.CancelledError, asyncio.TimeoutError):
            pass

    # Cancel in-flight bot handlers and close the bot's HTTP client
    if bot:
        try:
            logger.info("Stopping Telegram Bot polling...")
            await asyncio.wait_for(bot.stop(), timeout=2.0)
        except Exception as e:
            logger.warning("Error stopping Telegram Bot: %s", e)

    # Cancel & await local sync daemon
    if sync_daemon_task and not sync_daemon_task.done():
        sync_daemon_task.cancel()
        try:
            await asyncio.wait_for(sync_daemon_task, timeout=2.0)
        except (asyncio.CancelledError, asyncio.TimeoutError):
            pass

    await storage_client.close()
    await tg_client.close()
    await close_providers()

    # Close SQLite database engine and connection pools
    try:
        logger.info("Closing SQLite database connection pool...")
        await close_db()
    except Exception as e:
        logger.warning("Error closing database connections: %s", e)

    logger.info("✅ Telegram-NAS graceful shutdown complete.")


@asynccontextmanager
async def lifespan(app: FastAPI):
    from core.vault_lock import vault_lock
    with vault_lock():
        async with engine_lifespan(app):
            yield


from fastapi.middleware.cors import CORSMiddleware

# Initialize FastAPI app
app = FastAPI(
    title="Telegram-NAS",
    description="Engine-side encrypted cloud storage and WebNAS backed by Telegram",
    version="1.0.0",
    lifespan=lifespan,
)

# Enable CORS for dedicated frontend (localhost:3000, Vercel, etc.)
@app.middleware("http")
async def authenticate_before_body(request: Request, call_next):
    # FastAPI parses multipart bodies before endpoint dependencies. Reject
    # unauthorized uploads and untrusted write origins before spooling bytes.
    path, authorization = request.url.path, request.headers.get("authorization", "")
    client = request.client.host if request.client else None
    if path.startswith("/api/") and request.method != "OPTIONS":
        # Only passwords can be guessed: session tokens keep working while a client is blocked.
        password_attempt = settings.WEB_AUTH_ENABLED and authorization.lower().startswith("basic")
        try:
            if password_attempt:
                web_logins.check(client)
            await require_auth(request, await basic(request))
        except HTTPException as exc:
            if password_attempt and exc.status_code == 401:
                web_logins.record_failure(client)
            return JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)
    elif authorization and settings.WEBDAV_ENABLED and f"{path}/".startswith(f"{settings.WEBDAV_MOUNT_PATH.rstrip('/')}/"):
        # WsgiDAV checks Basic and Digest itself. Its 401 to a request without credentials is just the login prompt.
        try:
            webdav_logins.check(client)
        except HTTPException as exc:
            return JSONResponse({"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers)
        response = await call_next(request)
        if response.status_code == 401:
            webdav_logins.record_failure(client)
        return response
    return await call_next(request)


# CORS wraps the auth middleware so trusted dashboards can read 401/403 errors.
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
app.include_router(auth_router)
app.include_router(files_router, dependencies=[Depends(require_auth)])
app.include_router(system_router, dependencies=[Depends(require_auth)])


@app.exception_handler(VFSError)
async def vfs_error(request: Request, exc: VFSError):
    return JSONResponse(status_code=exc.status_code, content={"detail": str(exc)})


@app.exception_handler(IntegrityError)
async def integrity_error(request: Request, exc: IntegrityError):
    return JSONResponse(status_code=409, content={"detail": "Concurrent change or destination conflict; retry after refreshing"})


@app.exception_handler(TelegramAPIError)
async def storage_error(request: Request, exc: TelegramAPIError):
    return JSONResponse(status_code=502, content={"detail": "Telegram storage is unavailable"})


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


# Last mount: serves workers, public assets, and Next navigation payloads too.
if frontend_out_dir.exists():
    app.mount("/", StaticFiles(directory=str(frontend_out_dir), html=True), name="frontend")


def _run_cli():
    """CLI handler for running server or disaster recovery tools."""
    if len(sys.argv) > 1 and sys.argv[1] == "backup":
        from core.disaster_recovery import DisasterRecovery

        async def _do_backup():
            try:
                await init_db()
                dr = DisasterRecovery()
                file_id, msg_id = await dr.backup_to_telegram()
                print(f"✅ Backup created! Snapshot: {dr.last_snapshot_id}, Telegram File ID: {file_id}, Message ID: {msg_id}")
            finally:
                await close_db()

        asyncio.run(_do_backup())
        return

    if len(sys.argv) > 2 and sys.argv[1] == "restore":
        from core.disaster_recovery import DisasterRecovery
        backup_path = Path(sys.argv[2])
        if not backup_path.exists():
            print(f"❌ File not found: {backup_path}")
            raise SystemExit(2)

        async def _do_restore():
            try:
                dr = DisasterRecovery()
                payload = backup_path.read_bytes()
                await dr.restore_from_payload(payload, replace="--replace" in sys.argv,
                                              allow_legacy_plaintext="--allow-legacy-plaintext" in sys.argv)
                print("✅ Restore completed successfully! Validate cache-free file downloads before relying on this vault.")
            finally:
                await close_db()

        asyncio.run(_do_restore())
        return

    if len(sys.argv) > 1 and sys.argv[1] in ("audit", "rechunk", "forget-backup"):
        async def maintain_cli():
            import json
            from api.routes_files import crypto_engine, tg_client, cache_mgr
            from core.uploads import UploadService
            from core.maintenance import audit_vault, rechunk_file, forget_backup
            await init_db()
            storage = UploadService(crypto_engine, tg_client, cache_mgr, async_session_factory)
            try:
                if sys.argv[1] == "audit":
                    findings = await audit_vault(storage, remote="--remote" in sys.argv)
                    print(json.dumps(findings, indent=2))
                    if findings:
                        raise SystemExit(1)
                elif sys.argv[1] == "forget-backup" and len(sys.argv) > 2:
                    count = await forget_backup(storage, sys.argv[2])
                    print(f"Released {count} references. That snapshot is no longer guaranteed recoverable; remote cleanup is queued.")
                elif len(sys.argv) > 2:
                    node = await rechunk_file(storage, int(sys.argv[2]))
                    print(f"Rechunked {node.path}: {node.size} bytes; original preserved if publication failed")
                else:
                    raise SystemExit("Usage: python main.py rechunk NODE_ID (stop the server first)")
            finally:
                await tg_client.close()
                await close_db()
        asyncio.run(maintain_cli())
        return

    # Default: Run WebNAS server
    import copy
    log_config = copy.deepcopy(uvicorn.config.LOGGING_CONFIG)
    log_config["formatters"]["default"]["()"] = RedactingDefaultFormatter
    log_config["formatters"]["access"]["()"] = RedactingAccessFormatter
    uvicorn.run(
        "main:app",
        host=settings.SERVER_HOST,
        port=settings.resolved_server_port,
        reload=False,
        log_config=log_config,
    )


def run_cli():
    if len(sys.argv) > 1 and sys.argv[1] in ("backup", "restore", "audit", "rechunk", "forget-backup"):
        from core.vault_lock import vault_lock
        with vault_lock():
            _run_cli()
    else:
        _run_cli()


if __name__ == "__main__":
    run_cli()
