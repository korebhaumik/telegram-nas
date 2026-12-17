"""Durable staged uploads shared by every ingestion interface."""
import asyncio
import contextlib
import hashlib
import json
from uuid import uuid4
from sqlalchemy import select, update, delete
from database.models import FileNode, FileChunk, UploadJob, RemoteCleanup, BackupReference, ReadLease
from core.chunker import FileChunker
from database.identity import allocate_node_id
from core.vfs import VirtualFileSystem, VFSError, validate_name, public_path
from config import settings
from core import segments
from telegram_driver.client import TelegramAPIError

STREAM_PIECE_BYTES = 1024 * 1024


class AsyncReader:
    def __init__(self, stream):
        self.stream = stream

    async def read(self, size=-1):
        return await asyncio.to_thread(self.stream.read, size)


class UploadService:
    def __init__(self, crypto, tg_client, cache, session_factory):
        self.crypto, self.tg, self.cache = crypto, tg_client, cache
        self.sessions = session_factory
        self.vfs = VirtualFileSystem(crypto)
        self._lease_tasks = {}

    async def upload(self, stream, parent_path, filename, mime_type="application/octet-stream", job_id=None, *, expected=None):
        loop = asyncio.get_running_loop()
        slots = getattr(loop, "_nas_upload_slots", None)
        if slots is None:
            slots = asyncio.Semaphore(max(1, settings.MAX_CONCURRENT_UPLOADS))
            loop._nas_upload_slots = slots
        async with slots:
            return await self._upload(stream, parent_path, filename, mime_type, job_id, expected=expected)

    async def _upload(self, stream, parent_path, filename, mime_type, job_id, *, expected=None):
        validate_name(filename)
        target = public_path(f"{parent_path}/{filename}")
        job_id = job_id or uuid4().hex
        if len(job_id) > 64 or not job_id.replace("-", "").isalnum():
            raise VFSError("Invalid upload ID", 400)
        key = self.crypto.generate_file_key(mode=self.crypto.mode)
        wrapped, iv = self.crypto.wrap_file_key(key)
        async with self.sessions() as session:
            previous = await session.get(UploadJob, job_id)
            if previous:
                raise VFSError("Upload ID already used or cancelled")
            parent = await self.vfs.create_directory(session, parent_path, commit=False)
            old = await self.vfs.get_node_by_path(session, target)
            if expected is not None and ((old.id if old else None), (old.revision if old else None)) != expected:
                raise VFSError("Remote file changed; sync conflict requires resolution")
            if old and (old.is_directory or old.is_trash):
                raise VFSError("Destination is not an active regular file")
            session.add(UploadJob(id=job_id, target_path=target, expected_parent_id=parent.id,
                        expected_node_id=old.id if old else None,
                        expected_revision=old.revision if old else None,
                        encrypted_cek=wrapped, cek_iv=iv, mime_type=mime_type))
            await session.commit()
        manifest = []
        size = 0
        try:
            # A chunker is per upload; no shared mutable overall-hash state.
            chunker = FileChunker(self.crypto, settings.chunk_size_bytes)
            async for chunk in chunker.chunk_async_stream(stream, file_key=key):
                async with self.sessions() as session:
                    job = await session.get(UploadJob, job_id)
                    if not job or job.status != "uploading":
                        raise VFSError("Upload cancelled", 409)
                file_id, message_id = await self.tg.upload_chunk(chunk.encrypted_data,
                    f"{uuid4().hex}.bin", caption="NAS encrypted blob")
                entry = {"chunk_index": chunk.chunk_index, "tg_file_id": file_id,
                         "tg_message_id": message_id, "plaintext_size": chunk.plaintext_size,
                         "encrypted_size": chunk.encrypted_size, "iv": chunk.iv.hex(),
                         "tag": chunk.tag.hex(), "sha256_hash": chunk.sha256_hash,
                         "format_version": chunk.format_version}
                manifest.append(entry)
                # Persist remote identity before caching/other optional work.
                async with self.sessions() as session:
                    job = await session.get(UploadJob, job_id)
                    job.manifest = json.dumps(manifest)
                    await session.commit()
                await self.cache.put_chunk(file_id, chunk.encrypted_data)
                chunk.encrypted_data = None  # Free ~19 MiB before the next chunk is read.
                size += chunk.plaintext_size
            return await self.publish(job_id, manifest, size, chunker.last_async_overall_hash)
        except BaseException:
            # Also handles cancellation. The durable job covers process crashes.
            await asyncio.shield(self.abort(job_id, manifest))
            raise

    async def publish(self, job_id, manifest, size, overall_hash):
        async with self.sessions() as session:
            # First statement takes the SQLite writer lock and checks cancellation.
            result = await session.execute(update(UploadJob).where(UploadJob.id == job_id,
                UploadJob.status == "uploading").values(status="publishing"))
            if result.rowcount != 1:
                raise VFSError("Upload cancelled or already completed")
            job = await session.get(UploadJob, job_id)
            old = await self.vfs.get_node_by_path(session, job.target_path)
            if ((old.id if old else None) != job.expected_node_id
                    or (old.revision if old else None) != job.expected_revision):
                raise VFSError("Destination changed during upload; original file preserved")
            parent_path, name = job.target_path.rsplit("/", 1)
            parent = await self.vfs.get_node_by_path(session, parent_path or "/")
            await self.vfs.require_directory(session, parent)
            if job.expected_parent_id is not None and parent.id != job.expected_parent_id:
                raise VFSError("Destination directory changed while upload was in progress")
            if old:
                if old.is_directory or old.is_trash:
                    raise VFSError("Destination changed during upload")
                await self.vfs.queue_cleanup(session, list(old.chunks))
                await session.execute(delete(FileChunk).where(FileChunk.node_id == old.id))
                node = old
                node.revision += 1
                session.expire(node, ["chunks"])
            else:
                node = FileNode(id=await allocate_node_id(session), parent_id=parent.id, path=job.target_path, name=name, is_directory=False)
                session.add(node)
                await session.flush()
            node.size, node.sha256_hash, node.mime_type = size, overall_hash, job.mime_type
            node.encrypted_cek, node.cek_iv = job.encrypted_cek, job.cek_iv
            node.chunks_count = len(manifest)
            for entry in manifest:
                values = dict(entry)
                values["iv"], values["tag"] = bytes.fromhex(values["iv"]), bytes.fromhex(values["tag"])
                session.add(FileChunk(node_id=node.id, **values))
            # Keep a short-lived completion receipt so a late cancel cannot falsely
            # claim that an already-published upload was cancelled.
            job.status = "complete"
            job.expected_node_id, job.expected_revision = node.id, node.revision
            await session.commit()
            return await self.vfs.get_node_by_id(session, node.id)

    async def cancel(self, job_id):
        async with self.sessions() as session:
            result = await session.execute(update(UploadJob).where(UploadJob.id == job_id,
                        UploadJob.status == "uploading").values(status="cancelled"))
            job = await session.get(UploadJob, job_id)
            if job and job.status == "complete":
                await session.rollback()
                return False
            if not job:
                # A browser can cancel before multipart parsing has created the job.
                session.add(UploadJob(id=job_id, target_path="", encrypted_cek=b"", cek_iv=b"", mime_type="application/octet-stream", status="cancelled"))
            await session.commit()
            return True

    async def abort(self, job_id, manifest=None):
        from types import SimpleNamespace
        async with self.sessions() as session:
            job = await session.get(UploadJob, job_id)
            if job and job.status == "complete":
                return
            entries = manifest if manifest is not None else json.loads(job.manifest) if job else []
            await self.vfs.queue_cleanup(session, [SimpleNamespace(**c) for c in entries])
            if job:
                await session.delete(job)
            await session.commit()

    async def reconcile(self):
        """Run once before accepting writers. A crashed upload is never published."""
        async with self.sessions() as session:
            ids = list((await session.scalars(select(UploadJob.id).where(UploadJob.status != "complete"))).all())
        for job_id in ids:
            await self.abort(job_id)

    async def cleanup(self, limit=20):
        """Logical deletion succeeds even if Telegram cannot physically purge."""
        from datetime import datetime, timezone, timedelta
        now = datetime.now(timezone.utc)
        async with self.sessions() as session:
            rows = list((await session.scalars(select(RemoteCleanup).where((RemoteCleanup.next_attempt_at.is_(None)) | (RemoteCleanup.next_attempt_at <= now)).order_by(RemoteCleanup.attempts, RemoteCleanup.id).limit(limit))).all())
            # Load staged and leased blobs once per pass. Re-reading them per row
            # could not see anything newer: this session's transaction reads one
            # SQLite snapshot, and blobs of live files are protected below by
            # their FileChunk reference, which is how new read leases start.
            staged, leased_blobs = set(), set()
            if rows:
                for manifest in (await session.scalars(select(UploadJob.manifest).where(UploadJob.status != "complete"))).all():
                    staged.update(c["tg_file_id"] for c in json.loads(manifest))
                for blobs in (await session.scalars(select(ReadLease.blobs).where(ReadLease.expires_at > now))).all():
                    leased_blobs.update(json.loads(blobs))
            for row in rows:
                references = await session.scalar(select(FileChunk.id).where(FileChunk.tg_file_id == row.tg_file_id).limit(1))
                backed_up = await session.scalar(select(BackupReference.tg_file_id).where(BackupReference.tg_file_id == row.tg_file_id).limit(1))
                if row.tg_file_id in leased_blobs:
                    row.next_attempt_at = now + timedelta(minutes=2)
                    continue
                # Do not delete staged blobs either.
                if references or backed_up or row.tg_file_id in staged:
                    await session.delete(row)
                    continue
                ok = await self.tg.delete_blob(row.tg_file_id, row.tg_message_id)
                if ok:
                    await self.cache.remove_chunk(row.tg_file_id)
                    await session.delete(row)
                else:
                    row.attempts += 1
                    row.last_error = "Remote deletion unavailable (Telegram may refuse messages older than 48 hours)"
                    row.next_attempt_at = now + timedelta(seconds=min(86400, 2 ** min(row.attempts, 17)))
            await session.execute(delete(ReadLease).where(ReadLease.expires_at <= now))
            cutoff = datetime.now(timezone.utc) - timedelta(days=1)
            await session.execute(delete(UploadJob).where(UploadJob.updated_at < cutoff,
                (UploadJob.status == "complete") | ((UploadJob.status == "cancelled") & (UploadJob.target_path == ""))))
            await session.commit()

    async def open_read(self, node_id, expected_revision=None):
        from datetime import datetime, timezone, timedelta
        async with self.sessions() as session:
            await self.vfs.lock_namespace(session)
            node = await self.vfs.get_node_by_id(session, node_id)
            if not node or node.is_directory or node.is_trash:
                raise VFSError("File not found", 404)
            if expected_revision is not None and node.revision != expected_revision:
                raise VFSError("File changed; refresh the directory before reading it", 409)
            await self.vfs.require_directory(session, await self.vfs.get_node_by_id(session, node.parent_id))
            await self.verify_file(node)
            lease_id = uuid4().hex
            session.add(ReadLease(id=lease_id, blobs=json.dumps([c.tg_file_id for c in node.chunks]),
                                  expires_at=datetime.now(timezone.utc) + timedelta(hours=1)))
            await session.commit()
        async def heartbeat():
            while True:
                await asyncio.sleep(60)
                async with self.sessions() as session:
                    await session.execute(update(ReadLease).where(ReadLease.id == lease_id).values(expires_at=datetime.now(timezone.utc) + timedelta(hours=1)))
                    await session.commit()
        self._lease_tasks[lease_id] = asyncio.create_task(heartbeat())
        return node, lease_id

    async def close_read(self, lease_id):
        task = self._lease_tasks.pop(lease_id, None)
        if task:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        async with self.sessions() as session:
            await session.execute(delete(ReadLease).where(ReadLease.id == lease_id))
            await session.commit()

    async def verify_file(self, node):
        chunks = sorted(node.chunks, key=lambda c: c.chunk_index)
        def bad_format(c):
            version = c.format_version or segments.FORMAT_SINGLE
            if version == segments.FORMAT_SEGMENTED:
                return c.encrypted_size != segments.encrypted_size(c.plaintext_size)
            return version != segments.FORMAT_SINGLE
        if node.size < 0 or any(c.plaintext_size <= 0 or c.encrypted_size <= 0 or len(c.iv) != 12 or len(c.tag) != 16 or bad_format(c) for c in chunks) or [c.chunk_index for c in chunks] != list(range(len(chunks))) or sum(c.plaintext_size for c in chunks) != node.size:
            raise VFSError("Incomplete or corrupt chunk manifest", 422)
        return chunks

    def open_payload(self, chunk, payload, key):
        """Verifies and decrypts a whole stored chunk of either format."""
        if len(payload) != chunk.encrypted_size:
            raise ValueError("Chunk size mismatch")
        if (chunk.format_version or segments.FORMAT_SINGLE) == segments.FORMAT_SEGMENTED:
            plain = segments.open_payload(key, chunk.iv, chunk.plaintext_size, payload)
        else:
            plain = self.crypto.decrypt_chunk(payload, chunk.iv, key=key)
        if len(plain) != chunk.plaintext_size or hashlib.sha256(plain).hexdigest() != chunk.sha256_hash:
            raise ValueError("Chunk size or hash mismatch")
        return plain

    async def read_chunk(self, chunk, key):
        """Returns a whole verified chunk."""
        if (chunk.format_version or segments.FORMAT_SINGLE) == segments.FORMAT_SEGMENTED:
            plain = b"".join([piece async for piece in self.iter_range(chunk, key, 0, chunk.plaintext_size - 1)])
            if hashlib.sha256(plain).hexdigest() != chunk.sha256_hash:
                await self.cache.remove_chunk(chunk.tg_file_id)
                raise VFSError("File chunk integrity verification failed", 422)
            return plain
        return await self._read_single(chunk, key)

    @staticmethod
    async def slices(data, lo, hi):
        """Bytes lo..hi of an already verified chunk, in bounded pieces instead of one big copy."""
        view = memoryview(data)
        try:
            for position in range(lo, hi + 1, STREAM_PIECE_BYTES):
                yield bytes(view[position:min(hi + 1, position + STREAM_PIECE_BYTES)])
        finally:
            view.release()

    async def iter_range(self, chunk, key, lo, hi):
        """Yields verified plaintext for bytes lo..hi of a chunk, in pieces of at most 1 MiB.

        Format-2 chunks are read segment by segment: from the cache when present,
        otherwise with a ranged download of just the covering segments, and each
        segment is released only after it authenticates.
        """
        if (chunk.format_version or segments.FORMAT_SINGLE) != segments.FORMAT_SEGMENTED:
            async for piece in self.slices(await self._read_single(chunk, key), lo, hi):
                yield piece
            return
        size = chunk.plaintext_size
        index, last = lo // segments.SEGMENT_BYTES, hi // segments.SEGMENT_BYTES

        def piece(plain, at):
            start = at * segments.SEGMENT_BYTES
            return plain[max(lo, start) - start:min(hi, start + len(plain) - 1) - start + 1]

        def unseal(at, sealed):
            return segments.open_segment(key, chunk.iv, at, size, sealed)

        while index <= last:  # Cached segments first; a bad cache entry falls back to Telegram.
            _, _, start, length = segments.segment_span(index, size)
            sealed = await self.cache.read_range(chunk.tg_file_id, start, length)
            if sealed is None or len(sealed) != length:
                break
            try:
                plain = await asyncio.to_thread(unseal, index, sealed)
            except Exception:
                await self.cache.remove_chunk(chunk.tg_file_id)
                break
            yield piece(plain, index)
            index += 1

        failures = 0
        while index <= last:
            # Only a download of the whole chunk is worth caching.
            pending = self.cache.begin_put(chunk.tg_file_id) if index == 0 and last == segments.segment_count(size) - 1 else None
            first = segments.segment_span(index, size)[2]
            final = segments.segment_span(last, size)
            buffer = bytearray()
            try:
                async with contextlib.aclosing(self.tg.stream_range(chunk.tg_file_id, first, final[2] + final[3] - 1)) as stream:
                    async for data in stream:
                        buffer += data
                        while index <= last and len(buffer) >= segments.segment_span(index, size)[3]:
                            length = segments.segment_span(index, size)[3]
                            sealed = bytes(buffer[:length])
                            del buffer[:length]
                            try:
                                plain = await asyncio.to_thread(unseal, index, sealed)
                            except Exception as exc:
                                raise VFSError("File chunk integrity verification failed", 422) from exc
                            if pending:
                                await pending.write(sealed)
                            yield piece(plain, index)
                            index += 1
                if index <= last:
                    raise VFSError("File chunk integrity verification failed", 422)
                if pending:
                    await pending.commit()
            except TelegramAPIError:
                failures += 1
                if failures >= 5:
                    raise
                await asyncio.sleep(2 ** failures)  # Resume from the first unread segment.
            finally:
                if pending:
                    await pending.discard()

    async def _read_single(self, chunk, key):
        data = await self.cache.get_chunk(chunk.tg_file_id)
        for attempt in range(2):
            cached = data is not None
            if data is None:
                data = await self.tg.download_chunk(chunk.tg_file_id)
            try:
                plain = await asyncio.to_thread(self.open_payload, chunk, data, key)
                if not cached:
                    await self.cache.put_chunk(chunk.tg_file_id, data)
                return plain
            except Exception:
                await self.cache.remove_chunk(chunk.tg_file_id)
                if not cached or attempt:
                    raise VFSError("File chunk integrity verification failed", 422)
                data = None
