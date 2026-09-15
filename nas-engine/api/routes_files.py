import asyncio
import io
import re
import mimetypes
import logging
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form, Request, Response, Query, status
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession
from pydantic import BaseModel

from config import settings
from database.session import get_db
from core.crypto import CryptoEngine, get_crypto_engine
from core.chunker import FileChunker
from core.cache import ChunkCacheManager
from core.vfs import VirtualFileSystem, normalize_path
from telegram_driver.client import (
    TelegramStorageClient,
    TelegramAPIError,
    TelegramAuthError,
    TelegramPermissionError,
    TelegramRateLimitError,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/files", tags=["files"])

crypto_engine = get_crypto_engine()
chunker = FileChunker(crypto_engine, chunk_size_bytes=settings.chunk_size_bytes)
cache_mgr = ChunkCacheManager()
vfs = VirtualFileSystem(crypto_engine)
tg_client = TelegramStorageClient()


class MkdirRequest(BaseModel):
    path: str


class RenameRequest(BaseModel):
    node_id: int
    new_name: str


class MoveRequest(BaseModel):
    node_id: int
    target_dir_id: int


OS_METADATA_FILES = {".DS_Store", ".localized", "Thumbs.db", "desktop.ini"}


def is_metadata_file(name: str) -> bool:
    """Checks if a file is an OS metadata file or macOS AppleDouble resource file."""
    return name.startswith("._") or name in OS_METADATA_FILES


@router.get("")
async def list_files(
    path: Optional[str] = "/",
    parent_id: Optional[int] = None,
    trash: bool = False,
    include_hidden: bool = False,
    db: AsyncSession = Depends(get_db),
):
    """Lists files and folders inside a given directory, along with breadcrumb trail."""
    target_node = None
    if parent_id is not None:
        target_node = await vfs.get_node_by_id(db, parent_id)
    else:
        target_node = await vfs.get_node_by_path(db, path or "/")

    if not target_node:
        raise HTTPException(status_code=404, detail="Directory not found")

    items = await vfs.list_directory(db, parent_id=target_node.id, include_trash=trash)
    if not include_hidden:
        items = [item for item in items if not is_metadata_file(item.name)]
    breadcrumbs = await vfs.get_breadcrumbs(db, target_node.id)

    return {
        "current": target_node.to_dict(),
        "breadcrumbs": breadcrumbs,
        "items": [item.to_dict() for item in items],
    }


@router.get("/search")
async def search_files(
    q: str,
    trash: bool = False,
    include_hidden: bool = False,
    db: AsyncSession = Depends(get_db),
):
    """Searches for files and folders by name."""
    results = await vfs.search_nodes(db, query=q, is_trash=trash)
    if not include_hidden:
        results = [item for item in results if not is_metadata_file(item.name)]
    return {"results": [item.to_dict() for item in results]}


@router.post("/mkdir")
async def create_directory(
    req: MkdirRequest,
    db: AsyncSession = Depends(get_db),
):
    """Creates a new virtual directory."""
    node = await vfs.create_directory(db, req.path)
    return {"status": "success", "node": node.to_dict()}


@router.post("/rename")
async def rename_file(
    req: RenameRequest,
    db: AsyncSession = Depends(get_db),
):
    """Renames a file or folder."""
    node = await vfs.rename_node(db, req.node_id, req.new_name)
    if not node:
        raise HTTPException(status_code=400, detail="Cannot rename node")
    return {"status": "success", "node": node.to_dict()}


@router.post("/move")
async def move_file(
    req: MoveRequest,
    db: AsyncSession = Depends(get_db),
):
    """Moves a file or folder to a different directory."""
    node = await vfs.move_node(db, req.node_id, req.target_dir_id)
    if not node:
        raise HTTPException(status_code=400, detail="Cannot move node")
    return {"status": "success", "node": node.to_dict()}


@router.delete("/{node_id}")
async def delete_file(
    node_id: int,
    permanent: bool = False,
    db: AsyncSession = Depends(get_db),
):
    """Deletes a file (moves to trash or purges permanently)."""
    chunks_to_purge = await vfs.delete_node(db, node_id, permanent=permanent)
    if permanent and chunks_to_purge:
        # Delete chunks from Telegram storage channel
        for chunk in chunks_to_purge:
            if chunk.tg_message_id:
                await tg_client.delete_message(chunk.tg_message_id)

    return {"status": "success", "permanent": permanent}


@router.post("/restore/{node_id}")
async def restore_file(
    node_id: int,
    db: AsyncSession = Depends(get_db),
):
    """Restores an item from the trash."""
    await vfs.restore_from_trash(db, node_id)
    return {"status": "success"}


@router.post("/upload")
async def upload_file(
    file: UploadFile = File(...),
    parent_path: str = Form("/"),
    db: AsyncSession = Depends(get_db),
):
    """
    Accepts an uploaded file, splits it into encrypted chunks via streaming (O(1) memory),
    uploads them to Telegram, and registers the node in the VFS.
    Guarantees atomic rollback on failure to prevent orphaned nodes.
    Aware of configurable CHUNK_SIZE_MB from .env.
    """
    file_key = CryptoEngine.generate_file_key()
    filename = file.filename or "untitled"
    mime_type = file.content_type or "application/octet-stream"

    # 1. Register FileNode with initial zero size
    file_node = await vfs.create_file_node(
        session=db,
        parent_path=parent_path,
        filename=filename,
        size=0,
        mime_type=mime_type,
        file_key=file_key,
    )

    uploaded_chunks: list[tuple[str, Optional[int]]] = []
    total_plaintext_bytes = 0

    # 2. Stream, Chunk, Encrypt & Upload with O(1) RAM footprint
    try:
        async for prepared_chunk in chunker.chunk_async_stream(
            file, file_key=file_key, chunk_size_bytes=settings.chunk_size_bytes
        ):
            total_plaintext_bytes += prepared_chunk.plaintext_size
            chunk_name = f"{file_node.id}_{prepared_chunk.chunk_index}.bin"
            tg_file_id, tg_msg_id = await tg_client.upload_chunk(
                chunk_data=prepared_chunk.encrypted_data,
                chunk_name=chunk_name,
                caption=f"TG-NAS Chunk {prepared_chunk.chunk_index} for {filename}",
            )
            uploaded_chunks.append((tg_file_id, tg_msg_id))

            # Cache raw chunk locally for instant repeat access
            await cache_mgr.put_chunk(tg_file_id, prepared_chunk.encrypted_data)

            # Record chunk in database
            await vfs.add_chunk_record(
                session=db,
                node_id=file_node.id,
                chunk_index=prepared_chunk.chunk_index,
                tg_file_id=tg_file_id,
                tg_message_id=tg_msg_id,
                plaintext_size=prepared_chunk.plaintext_size,
                encrypted_size=prepared_chunk.encrypted_size,
                iv=prepared_chunk.iv,
                tag=prepared_chunk.tag,
                sha256_hash=prepared_chunk.sha256_hash,
            )

            # Gentle pacing to avoid triggering Telegram HTTP 429 on large multi-chunk uploads
            if prepared_chunk.chunk_index > 0 and prepared_chunk.chunk_index % 5 == 0:
                await asyncio.sleep(0.2)

        # Update final size and overall hash
        file_node.size = total_plaintext_bytes
        file_node.sha256_hash = chunker.last_async_overall_hash
        await db.commit()

        return {
            "status": "success",
            "node": file_node.to_dict(),
        }

    except Exception as exc:
        logger.error(
            "Upload failed for '%s' (%d bytes processed): %s. Rolling back file node and partial chunks...",
            filename,
            total_plaintext_bytes,
            exc,
        )
        # Rollback: delete the created file node and any chunk rows from the DB
        try:
            await vfs.delete_node(db, file_node.id, permanent=True)
        except Exception as rollback_err:
            logger.error("Failed to rollback file node %s: %s", file_node.id, rollback_err)

        # Cleanup: delete any chunks uploaded to Telegram during this attempt
        for tg_file_id, tg_msg_id in uploaded_chunks:
            try:
                if tg_msg_id:
                    await tg_client.delete_message(tg_msg_id)
                await cache_mgr.remove_chunk(tg_file_id)
            except Exception as cleanup_err:
                logger.warning("Failed to clean up uploaded chunk %s: %s", tg_file_id, cleanup_err)

        # Map to structured HTTP error responses
        if isinstance(exc, TelegramAuthError):
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Telegram authentication failed: TELEGRAM_BOT_TOKEN is invalid or revoked. Check .env and @BotFather.",
            )
        elif isinstance(exc, TelegramPermissionError):
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Telegram channel error: {exc.description}. Ensure TELEGRAM_CHANNEL_ID is valid and bot is an admin.",
            )
        elif isinstance(exc, TelegramRateLimitError):
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Telegram rate limit exceeded. Please wait a moment and retry.",
            )
        elif isinstance(exc, TelegramAPIError):
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Telegram storage error ({exc.endpoint}): {exc.description}",
            )
        else:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"File upload failed: {str(exc)}",
            )


async def _fetch_and_decrypt_chunk(chunk, file_key: bytes) -> bytes:
    """Helper to fetch an encrypted chunk from local cache or Telegram, and decrypt it."""
    encrypted_data = await cache_mgr.get_chunk(chunk.tg_file_id)
    if not encrypted_data:
        encrypted_data = await tg_client.download_chunk(chunk.tg_file_id)
        # Store in cache
        await cache_mgr.put_chunk(chunk.tg_file_id, encrypted_data)

    try:
        decrypted = crypto_engine.decrypt_chunk(encrypted_data, chunk.iv, key=file_key)
        return decrypted
    except Exception as e:
        logger.error("Failed to decrypt chunk for tg_file_id %s: %s", chunk.tg_file_id, e)
        raise HTTPException(
            status_code=422,
            detail=f"Cannot decrypt file chunk {chunk.chunk_index}: authentication tag mismatch."
        )


@router.get("/download/{node_id}")
async def download_file(
    node_id: int,
    inline: bool = Query(False),
    db: AsyncSession = Depends(get_db),
):
    """Streams the complete decrypted file to the user."""
    node = await vfs.get_node_by_id(db, node_id)
    if not node or node.is_directory or node.is_trash:
        raise HTTPException(status_code=404, detail="File not found")

    # Unwrap file key
    file_key = None
    if node.encrypted_cek is not None and node.cek_iv is not None:
        try:
            file_key = crypto_engine.unwrap_file_key(node.encrypted_cek, node.cek_iv)
        except Exception as e:
            logger.error("Failed to unwrap encryption key for node %s (%s): %s", node.id, node.name, e)
            raise HTTPException(
                status_code=422,
                detail="Cannot decrypt file: encryption key mismatch or legacy file from before persistent salt was configured."
            )

    chunks = sorted(node.chunks, key=lambda c: c.chunk_index)

    async def file_streamer():
        for chunk in chunks:
            chunk_bytes = await _fetch_and_decrypt_chunk(chunk, file_key)
            yield chunk_bytes

    headers = {
        "Content-Length": str(node.size),
        "Accept-Ranges": "bytes",
    }
    if inline:
        headers["Content-Disposition"] = "inline"
    else:
        headers["Content-Disposition"] = f'attachment; filename="{node.name}"'

    resolved_mime = node.mime_type
    if not resolved_mime or resolved_mime == "application/octet-stream":
        guessed, _ = mimetypes.guess_type(node.name)
        if guessed:
            resolved_mime = guessed

    return StreamingResponse(file_streamer(), media_type=resolved_mime or "application/octet-stream", headers=headers)


@router.get("/stream/{node_id}")
async def stream_media(
    node_id: int,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """
    HTTP 206 Partial Content video and audio streaming with byte-range support.
    Allows seeking directly within any point of large media files without downloading the entire file.
    """
    node = await vfs.get_node_by_id(db, node_id)
    if not node or node.is_directory or node.is_trash:
        raise HTTPException(status_code=404, detail="File not found")

    file_size = node.size
    range_header = request.headers.get("range")

    resolved_mime = node.mime_type
    if not resolved_mime or resolved_mime == "application/octet-stream":
        guessed, _ = mimetypes.guess_type(node.name)
        if guessed:
            resolved_mime = guessed

    # Unwrap file key
    file_key = None
    if node.encrypted_cek is not None and node.cek_iv is not None:
        try:
            file_key = crypto_engine.unwrap_file_key(node.encrypted_cek, node.cek_iv)
        except Exception as e:
            logger.error("Failed to unwrap media encryption key for node %s (%s): %s", node.id, node.name, e)
            raise HTTPException(
                status_code=422,
                detail="Cannot decrypt media stream: encryption key mismatch."
            )

    chunks_dict = {c.chunk_index: c for c in node.chunks}

    if not range_header:
        # Full content stream
        async def full_stream():
            for idx in sorted(chunks_dict.keys()):
                yield await _fetch_and_decrypt_chunk(chunks_dict[idx], file_key)

        return StreamingResponse(
            full_stream(),
            media_type=resolved_mime or "application/octet-stream",
            headers={"Content-Length": str(file_size), "Accept-Ranges": "bytes"}
        )

    # Parse Range: bytes=start-end
    range_match = re.search(r"bytes=(\d+)-(\d*)", range_header)
    if not range_match:
        raise HTTPException(status_code=416, detail="Requested range not satisfiable")

    start_byte = int(range_match.group(1))
    end_byte = int(range_match.group(2)) if range_match.group(2) else file_size - 1

    if start_byte >= file_size or end_byte >= file_size or start_byte > end_byte:
        return Response(
            status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE,
            headers={"Content-Range": f"bytes */{file_size}"}
        )

    content_length = (end_byte - start_byte) + 1
    needed_chunk_ranges = chunker.calculate_range_from_chunk_records(node.chunks, start_byte, end_byte)

    async def range_stream():
        for chunk, slice_start, slice_end in needed_chunk_ranges:
            chunk_data = await _fetch_and_decrypt_chunk(chunk, file_key)
            yield chunk_data[slice_start : slice_end + 1]

    headers = {
        "Content-Range": f"bytes {start_byte}-{end_byte}/{file_size}",
        "Accept-Ranges": "bytes",
        "Content-Length": str(content_length),
    }

    return StreamingResponse(
        range_stream(),
        status_code=status.HTTP_206_PARTIAL_CONTENT,
        media_type=resolved_mime or "application/octet-stream",
        headers=headers,
    )
