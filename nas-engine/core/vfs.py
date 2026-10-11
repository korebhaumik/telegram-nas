"""Filesystem invariants and atomic namespace mutations.

Upload writers must use UploadService; create_file_node is a metadata helper and
never destructively replaces an existing file.
"""
from typing import Optional, List, Dict, Any
from uuid import uuid4
from sqlalchemy import select, delete, update, func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload
from database.models import FileNode, FileChunk, RemoteCleanup
from database.identity import allocate_node_id
from core.crypto import CryptoEngine


class VFSError(ValueError):
    def __init__(self, message: str, status_code: int = 409):
        super().__init__(message)
        self.status_code = status_code


def validate_name(name: str) -> str:
    if (not name or name in (".", "..") or len(name) > 255
            or any(c in "/\\" or ord(c) < 32 or ord(c) == 127 for c in name)):
        raise VFSError("Invalid file or directory name", 400)
    return name


def normalize_path(path: str) -> str:
    if not isinstance(path, str):
        raise VFSError("Invalid path", 400)
    parts = [p for p in path.split("/") if p]
    for part in parts:
        validate_name(part)
    result = "/" + "/".join(parts)
    if len(result) > 1024:
        raise VFSError("Path is too long", 400)
    return result


def public_path(path: str) -> str:
    clean = normalize_path(path)
    if clean == "/.trash" or clean.startswith("/.trash/"):
        raise VFSError("Reserved path", 400)
    return clean


class VirtualFileSystem:
    def __init__(self, crypto_engine: CryptoEngine):
        self.crypto_engine = crypto_engine

    async def get_node_by_path(self, session, path):
        return (await session.execute(select(FileNode).options(selectinload(FileNode.chunks))
                .execution_options(populate_existing=True)
                .where(FileNode.path == normalize_path(path)))).scalar_one_or_none()

    async def get_node_by_id(self, session, node_id):
        return (await session.execute(select(FileNode).options(selectinload(FileNode.chunks))
                .execution_options(populate_existing=True)
                .where(FileNode.id == node_id))).scalar_one_or_none()

    async def require_directory(self, session, node):
        if not node:
            raise VFSError("Directory not found", 404)
        if not node.is_directory:
            raise VFSError("Parent is not a directory", 400)
        if node.is_trash:
            raise VFSError("Directory is in trash", 409)
        seen = set()
        current = node
        while current:
            if current.id in seen:
                raise VFSError("Filesystem parent cycle", 409)
            seen.add(current.id)
            if current.is_trash or not current.is_directory:
                raise VFSError("Ancestor is deleted or not a directory", 409)
            if current.parent_id is None:
                if current.path != "/":
                    raise VFSError("Directory is detached from Root", 409)
                break
            current = await self.get_node_by_id(session, current.parent_id)
            if current is None:
                raise VFSError("Missing ancestor directory", 409)
        return node

    async def list_directory(self, session, parent_id=None, path=None, include_trash=False):
        if include_trash:
            # Show deletion roots from every directory, not just Root's children.
            nodes = list((await session.scalars(select(FileNode).where(FileNode.is_trash.is_(True))
                         .options(selectinload(FileNode.chunks)))).all())
            by_id = {n.id: n for n in nodes}
            return sorted([n for n in nodes if n.parent_id not in by_id
                           or by_id[n.parent_id].trash_origin != n.trash_origin],
                          key=lambda n: (not n.is_directory, n.name))
        parent = await self.get_node_by_id(session, parent_id) if parent_id is not None else await self.get_node_by_path(session, path or "/")
        await self.require_directory(session, parent)
        return list((await session.scalars(select(FileNode).where(FileNode.parent_id == parent.id,
                     FileNode.is_trash.is_(False)).options(selectinload(FileNode.chunks))
                     .order_by(FileNode.is_directory.desc(), FileNode.name))).all())

    async def lock_namespace(self, session):
        # SQLite serializes writers before we read mutable namespace state.
        await session.execute(update(FileNode).where(FileNode.path == "/").values(revision=FileNode.revision))

    async def create_directory(self, session, path, *, commit=True):
        await self.lock_namespace(session)
        clean = public_path(path)
        current = await self.get_node_by_path(session, "/")
        if not current:
            current = FileNode(id=await allocate_node_id(session), name="", path="/", is_directory=True, size=0, mime_type="inode/directory")
            session.add(current)
            await session.flush()
        await self.require_directory(session, current)
        current_path = ""
        for part in [p for p in clean.split("/") if p]:
            current_path += "/" + part
            child = await self.get_node_by_path(session, current_path)
            if child:
                await self.require_directory(session, child)
            else:
                child = FileNode(id=await allocate_node_id(session), parent_id=current.id, name=part, path=current_path,
                                 is_directory=True, size=0, mime_type="inode/directory")
                session.add(child)
                await session.flush()
            current = child
        if commit:
            await session.commit()
        return current

    async def create_file_node(self, session, parent_path, filename, size,
                               mime_type="application/octet-stream", sha256_hash=None, file_key=None):
        validate_name(filename)
        parent = await self.create_directory(session, parent_path, commit=False)
        path = public_path(f"{parent.path}/{filename}")
        if await self.get_node_by_path(session, path):
            raise VFSError("Destination already exists; use staged upload to replace files")
        node = FileNode(id=await allocate_node_id(session), parent_id=parent.id, name=filename, path=path, size=size,
                        is_directory=False, mime_type=mime_type, sha256_hash=sha256_hash)
        if file_key is not None:
            node.encrypted_cek, node.cek_iv = self.crypto_engine.wrap_file_key(file_key)
        session.add(node)
        await session.commit()
        return node

    async def add_chunk_record(self, session, node_id, chunk_index, tg_file_id, tg_message_id,
                               plaintext_size, encrypted_size, iv, tag, sha256_hash):
        chunk = FileChunk(node_id=node_id, chunk_index=chunk_index, tg_file_id=tg_file_id,
                          tg_message_id=tg_message_id, plaintext_size=plaintext_size,
                          encrypted_size=encrypted_size, iv=iv, tag=tag, sha256_hash=sha256_hash)
        session.add(chunk)
        await session.flush()
        node = await session.get(FileNode, node_id)
        node.chunks_count = await session.scalar(select(func.count(FileChunk.id)).where(FileChunk.node_id == node_id))
        session.expire(node, ["chunks"])
        await session.commit()
        return chunk

    async def subtree(self, session, node):
        nodes = list((await session.scalars(select(FileNode).options(selectinload(FileNode.chunks)))).all())
        children = {}
        for n in nodes:
            children.setdefault(n.parent_id, []).append(n)
        result, seen = [], set()
        def visit(n):
            if n.id in seen:
                raise VFSError("Filesystem parent cycle")
            seen.add(n.id)
            result.append(n)
            for child in children.get(n.id, []):
                visit(child)
        visit(node)
        return result

    async def queue_cleanup(self, session, chunks):
        for chunk in chunks:
            if not chunk.tg_file_id:
                continue
            exists = await session.scalar(select(RemoteCleanup.id).where(RemoteCleanup.tg_file_id == chunk.tg_file_id))
            if not exists:
                session.add(RemoteCleanup(tg_file_id=chunk.tg_file_id, tg_message_id=chunk.tg_message_id))
                await session.flush()

    async def delete_node(self, session, node_id, permanent=False):
        await self.lock_namespace(session)
        node = await self.get_node_by_id(session, node_id)
        if not node:
            raise VFSError("Item not found", 404)
        if node.path == "/":
            raise VFSError("Root cannot be deleted", 403)
        nodes = await self.subtree(session, node)
        chunks = [c for n in nodes for c in n.chunks]
        if permanent:
            await self.queue_cleanup(session, chunks)
            # Explicit deepest-first deletion avoids ORM nulling parent references.
            for n in reversed(nodes):
                await session.execute(delete(FileChunk).where(FileChunk.node_id == n.id))
                await session.execute(delete(FileNode).where(FileNode.id == n.id))
        elif not node.is_trash:
            batch = uuid4().hex
            old = node.path
            for n in nodes:
                if n.is_trash:
                    continue  # Preserve independently deleted descendants.
                n.original_path = n.path
                n.path = f"/.trash/{batch}" + n.path[len(old):]
                n.trash_origin = batch
                n.is_trash = True
                n.revision += 1
        await session.commit()
        return chunks if permanent else []

    async def restore_from_trash(self, session, node_id):
        await self.lock_namespace(session)
        node = await self.get_node_by_id(session, node_id)
        if not node:
            raise VFSError("Item not found", 404)
        if not node.is_trash:
            return
        parent = await self.get_node_by_id(session, node.parent_id)
        await self.require_directory(session, parent)
        nodes = [n for n in await self.subtree(session, node) if n.is_trash and n.trash_origin == node.trash_origin]
        for n in nodes:
            target = public_path(n.original_path or n.path)
            existing = await self.get_node_by_path(session, target)
            if existing and existing.id != n.id:
                raise VFSError(f"Restore destination already exists: {target}")
        for n in nodes:
            n.path = n.original_path or n.path
            n.original_path = None
            n.trash_origin = None
            n.is_trash = False
            n.revision += 1
        await session.commit()

    async def relocate(self, session, node_id, target_dir_id, new_name, *, overwrite=False):
        await self.lock_namespace(session)
        node = await self.get_node_by_id(session, node_id)
        target = await self.get_node_by_id(session, target_dir_id)
        if not node:
            raise VFSError("Item not found", 404)
        if node.path == "/" or node.is_trash:
            raise VFSError("Cannot move Root or a trashed item", 403)
        validate_name(new_name)
        await self.require_directory(session, target)
        nodes = await self.subtree(session, node)
        if target.id in {n.id for n in nodes}:
            raise VFSError("Cannot move a directory into itself or a descendant", 400)
        new_path = public_path(f"{target.path}/{new_name}")
        old_path = node.path
        if new_path == old_path:
            return node
        dest = await self.get_node_by_path(session, new_path)
        if dest:
            if not overwrite:
                raise VFSError("Destination already exists")
            dest_nodes = await self.subtree(session, dest)
            if node.id in {n.id for n in dest_nodes}:
                raise VFSError("Destination is an ancestor", 400)
            await self.queue_cleanup(session, [c for n in dest_nodes for c in n.chunks])
            for n in reversed(dest_nodes):
                await session.execute(delete(FileChunk).where(FileChunk.node_id == n.id))
                await session.execute(delete(FileNode).where(FileNode.id == n.id))
        for n in nodes:
            if not n.is_trash:
                n.path = new_path + n.path[len(old_path):]
            if n.original_path and (n.original_path == old_path or n.original_path.startswith(old_path + "/")):
                n.original_path = new_path + n.original_path[len(old_path):]
            n.revision += 1
            if len(n.path) > 1024:
                raise VFSError("Destination path is too long", 400)
        node.parent_id, node.name = target.id, new_name
        await session.commit()
        return node

    async def rename_node(self, session, node_id, new_name):
        node = await self.get_node_by_id(session, node_id)
        if not node or node.parent_id is None:
            raise VFSError("Cannot rename item", 400)
        return await self.relocate(session, node_id, node.parent_id, new_name)

    async def move_node(self, session, node_id, target_dir_id):
        node = await self.get_node_by_id(session, node_id)
        if not node:
            raise VFSError("Item not found", 404)
        return await self.relocate(session, node_id, target_dir_id, node.name)

    async def get_breadcrumbs(self, session, node_id):
        result, seen = [], set()
        node = await self.get_node_by_id(session, node_id)
        while node:
            if node.id in seen:
                raise VFSError("Filesystem parent cycle")
            seen.add(node.id)
            result.insert(0, {"id": node.id, "name": node.name or "Root", "path": node.path})
            node = await self.get_node_by_id(session, node.parent_id) if node.parent_id else None
        return result

    async def search_nodes(self, session, query, is_trash=False):
        # Literal substring search, not a user-controlled LIKE expression.
        escaped = query.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        return list((await session.scalars(select(FileNode).where(FileNode.name.ilike(f"%{escaped}%", escape="\\"),
                     FileNode.is_trash == is_trash, FileNode.path != "/")
                     .options(selectinload(FileNode.chunks)).order_by(FileNode.is_directory.desc(), FileNode.name))).all())

    async def get_storage_stats(self, session):
        async def count(*conditions):
            return await session.scalar(select(func.count(FileNode.id)).where(*conditions)) or 0
        return {
            "total_files": await count(FileNode.is_directory.is_(False), FileNode.is_trash.is_(False)),
            "total_directories": await count(FileNode.is_directory.is_(True), FileNode.is_trash.is_(False), FileNode.path != "/"),
            "total_bytes": await session.scalar(select(func.sum(FileNode.size)).where(FileNode.is_directory.is_(False), FileNode.is_trash.is_(False))) or 0,
            "total_chunks": await session.scalar(select(func.count(FileChunk.id))) or 0,
            "trash_items": await count(FileNode.is_trash.is_(True)),
            "pending_remote_cleanup": await session.scalar(select(func.count(RemoteCleanup.id))) or 0,
        }
