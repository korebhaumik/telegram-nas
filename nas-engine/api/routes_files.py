import asyncio
import contextlib
import hashlib
import logging
import mimetypes
import re
from urllib.parse import quote
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, Request, Response, Query
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from pydantic import BaseModel
from config import settings
from database.session import get_db
from core.crypto import get_crypto_engine
from core.cache import ChunkCacheManager
from core.vfs import VirtualFileSystem, VFSError, public_path
from core.uploads import UploadService, AsyncReader
from core.upload_sessions import UploadSessionStore
from telegram_driver.client import TelegramStorageClient, TelegramAPIError, TelegramRateLimitError

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/files", tags=["files"])
crypto_engine = get_crypto_engine()
cache_mgr = ChunkCacheManager()
vfs = VirtualFileSystem(crypto_engine)
tg_client = TelegramStorageClient()


upload_sessions = UploadSessionStore(settings.upload_sessions_dir, settings.UPLOAD_PART_MAX_MB * 1024 * 1024)
publishing_tasks: dict[str, asyncio.Task] = {}


def service(db):
    return UploadService(crypto_engine, tg_client, cache_mgr, async_sessionmaker(db.bind, expire_on_commit=False, autoflush=False))


class MkdirRequest(BaseModel):
    path: str


class RenameRequest(BaseModel):
    node_id: int
    new_name: str


class MoveRequest(BaseModel):
    node_id: int
    target_dir_id: int


OS_METADATA_FILES = {".DS_Store", ".localized", "Thumbs.db", "desktop.ini"}


def is_metadata_file(name):
    return name.startswith("._") or name in OS_METADATA_FILES


@router.get("")
async def list_files(path: Optional[str] = "/", parent_id: Optional[int] = None, trash: bool = False,
                     include_hidden: bool = False, db: AsyncSession = Depends(get_db)):
    target = await vfs.get_node_by_id(db, parent_id) if parent_id is not None else await vfs.get_node_by_path(db, public_path(path or "/"))
    await vfs.require_directory(db, target)
    items = await vfs.list_directory(db, parent_id=target.id, include_trash=trash)
    if not include_hidden:
        items = [n for n in items if not is_metadata_file(n.name)]
    return {"current": target.to_dict(), "breadcrumbs": await vfs.get_breadcrumbs(db, target.id), "items": [n.to_dict() for n in items]}


@router.get("/trash/{node_id}")
async def browse_trash(node_id: int, db: AsyncSession = Depends(get_db)):
    node = await vfs.get_node_by_id(db, node_id)
    if not node or not node.is_trash or not node.is_directory:
        raise HTTPException(404, "Trashed directory not found")
    nodes = await vfs.subtree(db, node)
    return {"current": node.to_dict(), "items": [n.to_dict() for n in nodes if n.parent_id == node.id and n.is_trash]}


@router.get("/search")
async def search_files(q: str, trash: bool = False, include_hidden: bool = False, db: AsyncSession = Depends(get_db)):
    nodes = await vfs.search_nodes(db, q, is_trash=trash)
    return {"results": [n.to_dict() for n in nodes if include_hidden or not is_metadata_file(n.name)]}


@router.post("/mkdir")
async def create_directory(req: MkdirRequest, db: AsyncSession = Depends(get_db)):
    node = await vfs.create_directory(db, req.path)
    return {"status": "success", "node": node.to_dict()}


@router.post("/rename")
async def rename_file(req: RenameRequest, db: AsyncSession = Depends(get_db)):
    node = await vfs.rename_node(db, req.node_id, req.new_name)
    return {"status": "success", "node": node.to_dict()}


@router.post("/move")
async def move_file(req: MoveRequest, db: AsyncSession = Depends(get_db)):
    node = await vfs.move_node(db, req.node_id, req.target_dir_id)
    return {"status": "success", "node": node.to_dict()}


@router.delete("/{node_id}")
async def delete_file(node_id: int, permanent: bool = False, db: AsyncSession = Depends(get_db)):
    await vfs.delete_node(db, node_id, permanent=permanent)
    return {"status": "success", "permanent": permanent, "remote_cleanup": "queued" if permanent else None}


@router.post("/restore/{node_id}")
async def restore_file(node_id: int, db: AsyncSession = Depends(get_db)):
    await vfs.restore_from_trash(db, node_id)
    return {"status": "success"}


@router.post("/upload")
async def upload_file(file: UploadFile = File(...), parent_path: str = Form("/"),
                      upload_id: Optional[str] = Form(None), db: AsyncSession = Depends(get_db)):
    try:
        node = await service(db).upload(file, parent_path, file.filename or "untitled",
                                        file.content_type or "application/octet-stream", upload_id)
        return {"status": "success", "node": node.to_dict()}
    except TelegramRateLimitError as exc:
        raise HTTPException(429, "Telegram rate limit exceeded; retry later") from exc
    except TelegramAPIError as exc:
        raise HTTPException(502, f"Telegram storage error ({exc.endpoint}): {exc.description}") from exc
    finally:
        await file.close()


class UploadSessionRequest(BaseModel):
    upload_id: str
    filename: str
    size: int
    parent_path: str = "/"
    mime_type: str = "application/octet-stream"


def session_view(meta):
    return {key: meta[key] for key in ("upload_id", "state", "size", "received", "error", "node")} | {
        "part_size": settings.UPLOAD_PART_MB * 1024 * 1024}


@router.post("/uploads")
async def start_upload_session(req: UploadSessionRequest):
    """Start a resumable upload; parts are then PUT in order by byte offset."""
    return session_view(await upload_sessions.create(req.upload_id, req.parent_path, req.filename,
                                                     req.size, req.mime_type))


@router.get("/uploads/{upload_id}")
async def get_upload_session(upload_id: str):
    meta = await upload_sessions.get(upload_id)
    if meta["state"] == "publishing" and upload_id not in publishing_tasks:
        await upload_sessions.set_state(upload_id, "failed", error="Engine restarted while publishing; upload again")
        meta = await upload_sessions.get(upload_id)
    return session_view(meta)


@router.put("/uploads/{upload_id}")
async def put_upload_part(upload_id: str, request: Request, offset: int = Query(..., ge=0)):
    received = await upload_sessions.append(upload_id, offset, request.stream())
    return {"upload_id": upload_id, "received": received}


@router.post("/uploads/{upload_id}/complete", status_code=202)
async def complete_upload_session(upload_id: str, db: AsyncSession = Depends(get_db)):
    """Publish a fully received session in the background; poll GET for the result.

    Publishing re-encrypts and sends every chunk to Telegram, which can outlast
    a reverse proxy's response timeout, so this returns immediately.
    """
    async with upload_sessions.lock(upload_id):
        meta = await upload_sessions.get(upload_id)
        if meta["state"] != "receiving":
            return session_view(meta)
        if meta["received"] != meta["size"]:
            raise HTTPException(409, f"Upload incomplete; resume at {meta['received']}")
        await upload_sessions.set_state(upload_id, "publishing")
    uploads = service(db)

    async def publish():
        try:
            with open(upload_sessions.part_file(upload_id), "rb") as staged:
                node = await uploads.upload(AsyncReader(staged), meta["parent_path"], meta["filename"],
                                            meta["mime_type"], upload_id)
            await upload_sessions.set_state(upload_id, "complete", node=node.to_dict())
        except TelegramRateLimitError:
            await upload_sessions.set_state(upload_id, "failed", error="Telegram rate limit exceeded; retry later")
        except TelegramAPIError as exc:
            await upload_sessions.set_state(upload_id, "failed", error=f"Telegram storage error ({exc.endpoint}): {exc.description}")
        except VFSError as exc:
            await upload_sessions.set_state(upload_id, "failed", error=str(exc))
        except Exception as exc:
            logger.exception("Resumable upload %s failed", upload_id)
            await upload_sessions.set_state(upload_id, "failed", error=f"Upload failed: {type(exc).__name__}")
        finally:
            publishing_tasks.pop(upload_id, None)

    publishing_tasks[upload_id] = asyncio.create_task(publish())
    return session_view(await upload_sessions.get(upload_id))


@router.delete("/uploads/{upload_id}")
async def cancel_upload(upload_id: str, db: AsyncSession = Depends(get_db)):
    cancelled = await service(db).cancel(upload_id)
    try:
        meta = await upload_sessions.get(upload_id)
    except VFSError:
        meta = None
    if meta and meta["state"] == "receiving":
        await upload_sessions.remove(upload_id)
    # A publishing session is stopped by the cancelled job and then marked failed.
    return {"status": "cancelled" if cancelled else "not_pending"}


def parse_range(value, size):
    """Single range; legal multiple ranges are ignored (full 200 response)."""
    if not value:
        return None
    if "," in value:
        return None
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", value.strip())
    if not match or not any(match.groups()) or size == 0:
        raise VFSError("Requested range not satisfiable", 416)
    first, last = match.groups()
    if not first:
        length = int(last)
        if length <= 0:
            raise VFSError("Requested range not satisfiable", 416)
        return max(0, size - length), size - 1
    start = int(first)
    end = min(int(last), size - 1) if last else size - 1
    if start >= size or start > end:
        raise VFSError("Requested range not satisfiable", 416)
    return start, end


async def send_file(node_id, request, db, inline):
    revision = request.query_params.get("revision")
    if revision is not None and (len(revision) > 20 or not revision.isdecimal()):
        raise HTTPException(400, "Invalid revision")
    reader = service(db)
    node, lease_id = await reader.open_read(node_id, int(revision) if revision is not None else None)
    try:
        return await _send_open_file(node, lease_id, reader, request, inline)
    except BaseException:
        await asyncio.shield(reader.close_read(lease_id))
        raise


async def _send_open_file(node, lease_id, reader, request, inline):
    chunks = await reader.verify_file(node)
    try:
        key = crypto_engine.unwrap_file_key(node.encrypted_cek, node.cek_iv) if node.encrypted_cek is not None and node.cek_iv is not None else None
    except Exception as exc:
        raise HTTPException(422, "Cannot decrypt file: vault key mismatch") from exc
    try:
        etag = f'"{node.id}-{node.revision}-{node.sha256_hash or node.size}"'
        range_header = request.headers.get("range")
        if request.headers.get("if-range") and request.headers["if-range"] != etag:
            range_header = None
        selected = parse_range(range_header, node.size)
    except VFSError:
        await reader.close_read(lease_id)
        return Response(status_code=416, headers={"Content-Range": f"bytes */{node.size}"})
    start, end = selected or (0, node.size - 1)
    mime = node.mime_type
    if not mime or mime == "application/octet-stream":
        mime = mimetypes.guess_type(node.name)[0] or "application/octet-stream"
    # Active documents never execute with API-origin privileges.
    active = mime in ("text/html", "image/svg+xml", "application/xhtml+xml")
    disposition = "inline" if inline and not active else "attachment"
    fallback = re.sub(r'[^\x20-\x7E]|["\\]', "_", node.name)
    headers = {"Content-Length": str(max(0, end - start + 1)), "Accept-Ranges": "bytes",
               "Content-Disposition": f"{disposition}; filename=\"{fallback}\"; filename*=UTF-8''{quote(node.name, safe='')}",
               "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'",
               "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "ETag": etag}
    if selected:
        headers["Content-Range"] = f"bytes {start}-{end}/{node.size}"
    ranges = []
    offset = 0
    for chunk in chunks:
        chunk_end = offset + chunk.plaintext_size - 1
        if chunk_end >= start and offset <= end:
            ranges.append((chunk, max(0, start-offset), min(chunk.plaintext_size-1, end-offset)))
        offset += chunk.plaintext_size
    if request.method == "HEAD" or not ranges:
        await reader.close_read(lease_id)
        return Response(status_code=206 if selected else 200, media_type=mime, headers=headers)

    def single(chunk):
        return (chunk.format_version or 1) == 1

    async def pieces():
        # Format-1 chunks verify as a whole, so fetch chunk N+1 while chunk N is sent:
        # at most one extra chunk resident. Format-2 chunks stream segment by segment.
        upcoming = None
        try:
            for index, (chunk, lo, hi) in enumerate(ranges):
                if single(chunk):
                    if upcoming is not None:
                        data, upcoming = await upcoming, None
                    else:
                        data = await reader.read_chunk(chunk, key)
                    following = ranges[index + 1][0] if index + 1 < len(ranges) else None
                    if following is not None and single(following):
                        upcoming = asyncio.create_task(reader.read_chunk(following, key))
                    chunk_pieces = reader.slices(data, lo, hi)
                    del data
                else:
                    chunk_pieces = reader.iter_range(chunk, key, lo, hi)
                async with contextlib.aclosing(chunk_pieces) as current:
                    async for piece in current:
                        yield piece
        finally:
            if upcoming is not None:
                upcoming.cancel()
                try:
                    await upcoming
                except (asyncio.CancelledError, Exception):
                    pass

    source = pieces()
    try:
        # Catch the first storage/integrity failure before committing response headers.
        first = await anext(source)
    except BaseException:
        await source.aclose()
        raise

    async def stream():
        digest = hashlib.sha256()
        try:
            piece = first
            while True:
                if not selected:
                    digest.update(piece)
                yield piece
                try:
                    piece = await anext(source)
                except StopAsyncIteration:
                    break
            if not selected and node.sha256_hash and digest.hexdigest() != node.sha256_hash:
                raise VFSError("Overall file integrity verification failed", 422)
        finally:
            await source.aclose()
            await asyncio.shield(reader.close_read(lease_id))
    return StreamingResponse(stream(), status_code=206 if selected else 200, media_type=mime, headers=headers)


@router.api_route("/download/{node_id}", methods=["GET", "HEAD"])
async def download_file(node_id: int, request: Request, inline: bool = Query(False), db: AsyncSession = Depends(get_db)):
    return await send_file(node_id, request, db, inline)


@router.api_route("/stream/{node_id}", methods=["GET", "HEAD"])
async def stream_media(node_id: int, request: Request, db: AsyncSession = Depends(get_db)):
    return await send_file(node_id, request, db, True)
