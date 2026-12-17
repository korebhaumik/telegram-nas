"""Resumable upload sessions: ordered parts staged on disk, then published.

A session is two files under the vault: `<id>.json` (metadata and state) and
`<id>.part` (bytes received so far). The part file's length is the resume
point, so a dropped connection loses at most the part in flight.
"""
import asyncio
import json
import os
import shutil
import time
from pathlib import Path

from core.vfs import VFSError, public_path, validate_name

STATES = ("receiving", "publishing", "complete", "failed")
_locks: dict[str, asyncio.Lock] = {}


def validate_upload_id(upload_id):
    if not upload_id or len(upload_id) > 64 or not upload_id.replace("-", "").isalnum():
        raise VFSError("Invalid upload ID", 400)
    return upload_id


class UploadSessionStore:
    def __init__(self, root, part_max_bytes, free_space_margin=64 * 1024 * 1024):
        self.root = Path(root)
        self.part_max_bytes = part_max_bytes
        self.free_space_margin = free_space_margin

    def _meta_path(self, upload_id):
        return self.root / f"{validate_upload_id(upload_id)}.json"

    def _part_path(self, upload_id):
        return self.root / f"{validate_upload_id(upload_id)}.part"

    def lock(self, upload_id):
        return _locks.setdefault(upload_id, asyncio.Lock())

    def _write_meta(self, upload_id, meta):
        path = self._meta_path(upload_id)
        temp = path.with_suffix(".json.tmp")
        temp.write_text(json.dumps(meta))
        os.replace(temp, path)

    def _read(self, upload_id):
        try:
            meta = json.loads(self._meta_path(upload_id).read_text())
        except FileNotFoundError:
            raise VFSError("Upload session not found or expired", 404)
        part = self._part_path(upload_id)
        meta["received"] = part.stat().st_size if part.exists() else (meta["size"] if meta["state"] == "complete" else 0)
        meta["upload_id"] = upload_id
        return meta

    async def get(self, upload_id):
        return await asyncio.to_thread(self._read, upload_id)

    async def create(self, upload_id, parent_path, filename, size, mime_type):
        validate_upload_id(upload_id)
        validate_name(filename)
        parent_path = public_path(parent_path or "/")
        if size < 0:
            raise VFSError("Invalid upload size", 400)

        def create():
            self.root.mkdir(parents=True, exist_ok=True)
            if self._meta_path(upload_id).exists():
                raise VFSError("Upload ID already used", 409)
            if shutil.disk_usage(self.root).free < size + self.free_space_margin:
                raise VFSError("Not enough free disk space to stage this upload", 507)
            self._part_path(upload_id).touch()
            self._write_meta(upload_id, {"parent_path": parent_path, "filename": filename, "size": size,
                                         "mime_type": mime_type, "state": "receiving", "error": None,
                                         "node": None, "created_at": time.time()})
            return self._read(upload_id)
        async with self.lock(upload_id):
            return await asyncio.to_thread(create)

    async def append(self, upload_id, offset, pieces):
        """Append one part at `offset`; returns the new received byte count."""
        async with self.lock(upload_id):
            meta = await self.get(upload_id)
            if meta["state"] != "receiving":
                raise VFSError("Upload session is no longer accepting parts", 409)
            if offset != meta["received"]:
                raise VFSError(f"Part offset mismatch; resume at {meta['received']}", 409)
            limit = min(self.part_max_bytes, meta["size"] - offset)
            output = await asyncio.to_thread(open, self._part_path(upload_id), "ab")
            written = 0
            try:
                async for piece in pieces:
                    if not piece:
                        continue
                    written += len(piece)
                    if written > limit:
                        raise VFSError("Part exceeds the allowed size", 413)
                    await asyncio.to_thread(output.write, piece)
            finally:
                await asyncio.to_thread(output.close)
                # A part that broke a limit is discarded; anything else that was
                # written (e.g. a dropped connection) stays as the resume point.
                if written > limit:
                    await asyncio.to_thread(os.truncate, self._part_path(upload_id), offset)
            await asyncio.to_thread(os.utime, self._meta_path(upload_id), None)
            return offset + written

    async def set_state(self, upload_id, state, *, error=None, node=None):
        assert state in STATES

        def update():
            meta = json.loads(self._meta_path(upload_id).read_text())
            meta.update(state=state, error=error, node=node)
            self._write_meta(upload_id, meta)
            if state in ("complete", "failed"):
                self._part_path(upload_id).unlink(missing_ok=True)
        await asyncio.to_thread(update)

    def part_file(self, upload_id):
        return self._part_path(upload_id)

    async def remove(self, upload_id):
        def remove():
            self._part_path(upload_id).unlink(missing_ok=True)
            self._meta_path(upload_id).unlink(missing_ok=True)
        async with self.lock(upload_id):
            await asyncio.to_thread(remove)
        _locks.pop(upload_id, None)

    async def expire(self, ttl_seconds, active=()):
        """Remove sessions idle longer than the TTL, except ones being published."""
        def expire():
            removed = []
            if not self.root.exists():
                return removed
            cutoff = time.time() - ttl_seconds
            for meta_path in self.root.glob("*.json"):
                upload_id = meta_path.stem
                try:
                    if upload_id in active or meta_path.stat().st_mtime >= cutoff:
                        continue
                    (self.root / f"{upload_id}.part").unlink(missing_ok=True)
                    meta_path.unlink(missing_ok=True)
                    removed.append(upload_id)
                except (FileNotFoundError, VFSError):
                    continue
            return removed
        removed = await asyncio.to_thread(expire)
        for upload_id in removed:
            _locks.pop(upload_id, None)
        return removed
