"""Offline vault auditing and safe migration of legacy oversized chunks."""
import hashlib
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from database.models import FileNode
from core.uploads import UploadService
from core.vfs import VFSError


async def audit_vault(service, *, remote=False):
    async with service.sessions() as session:
        nodes = list((await session.scalars(select(FileNode).options(selectinload(FileNode.chunks)))).all())
    by_id = {n.id: n for n in nodes}
    findings = []
    for node in nodes:
        if node.path == "/" and (node.is_trash or not node.is_directory or node.parent_id is not None):
            findings.append({"id": node.id, "path": node.path, "issue": "invalid Root"})
        if node.path != "/" and (node.parent_id not in by_id or not by_id[node.parent_id].is_directory):
            findings.append({"id": node.id, "path": node.path, "issue": "missing/non-directory parent"})
        seen, current = set(), node
        while current:
            if current.id in seen:
                findings.append({"id": node.id, "path": node.path, "issue": "parent cycle"})
                break
            seen.add(current.id)
            current = by_id.get(current.parent_id)
        if node.is_directory:
            continue
        if any(c.encrypted_size > 20_000_000 for c in node.chunks):
            findings.append({"id": node.id, "path": node.path, "issue": "legacy oversized chunks: preserve cache and rechunk"})
        try:
            chunks = await service.verify_file(node)
            key = service.crypto.unwrap_file_key(node.encrypted_cek, node.cek_iv) if node.encrypted_cek is not None else None
            if remote:
                digest = hashlib.sha256()
                for chunk in chunks:
                    # Deliberately bypass the cache without deleting it.
                    encrypted = await service.tg.download_chunk(chunk.tg_file_id)
                    plain = service.crypto.decrypt_chunk(encrypted, chunk.iv, key=key)
                    if len(plain) != chunk.plaintext_size or hashlib.sha256(plain).hexdigest() != chunk.sha256_hash:
                        raise ValueError("Remote chunk integrity mismatch")
                    digest.update(plain)
                if node.sha256_hash and digest.hexdigest() != node.sha256_hash:
                    raise ValueError("File hash mismatch")
        except Exception as exc:
            findings.append({"id": node.id, "path": node.path, "issue": str(exc)})
    return findings


class ChunkSource:
    def __init__(self, node, service):
        self.service = service
        self.chunks = sorted(node.chunks, key=lambda c: c.chunk_index)
        self.key = service.crypto.unwrap_file_key(node.encrypted_cek, node.cek_iv) if node.encrypted_cek is not None else None
        self.index = 0
        self.buffer = b""
        self.offset = 0

    async def read(self, size):
        result = bytearray()
        while len(result) < size:
            if self.offset == len(self.buffer):
                if self.index == len(self.chunks):
                    break
                self.buffer = await self.service.read_chunk(self.chunks[self.index], self.key)
                self.offset = 0
                self.index += 1
            count = min(size - len(result), len(self.buffer) - self.offset)
            result.extend(self.buffer[self.offset:self.offset+count])
            self.offset += count
        return bytes(result)


async def forget_backup(service, snapshot_id):
    from database.models import BackupReference
    from sqlalchemy import delete
    async with service.sessions() as session:
        await service.vfs.lock_namespace(session)
        references = list((await session.scalars(select(BackupReference).where(BackupReference.snapshot_id == snapshot_id))).all())
        if not references:
            raise VFSError("Snapshot not found", 404)
        await service.vfs.queue_cleanup(session, references)
        await session.execute(delete(BackupReference).where(BackupReference.snapshot_id == snapshot_id))
        await session.commit()
        return len(references)


async def rechunk_file(service, node_id):
    async with service.sessions() as session:
        node = await service.vfs.get_node_by_id(session, node_id)
        if not node or node.is_directory or node.is_trash:
            raise VFSError("Select an active regular file")
        await service.verify_file(node)
    parent, name = node.path.rsplit("/", 1)
    return await service.upload(ChunkSource(node, service), parent or "/", name, node.mime_type,
                                expected=(node.id, node.revision))
