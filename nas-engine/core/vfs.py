from typing import Optional, List, Tuple, Dict, Any
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, update, delete, func
from sqlalchemy.orm import selectinload
from database.models import FileNode, FileChunk
from core.crypto import CryptoEngine


def normalize_path(path: str) -> str:
    """Normalizes virtual paths so '/' is the root and trailing slashes are removed."""
    if not path or path == "/":
        return "/"
    parts = [p for p in path.strip().split("/") if p]
    return "/" + "/".join(parts)


class VirtualFileSystem:
    """
    High-level Virtual File System interface backed by SQLite.
    """

    def __init__(self, crypto_engine: CryptoEngine):
        self.crypto_engine = crypto_engine

    async def get_node_by_path(self, session: AsyncSession, path: str) -> Optional[FileNode]:
        clean_path = normalize_path(path)
        result = await session.execute(
            select(FileNode)
            .options(selectinload(FileNode.chunks))
            .where(FileNode.path == clean_path)
        )
        return result.scalar_one_or_none()

    async def get_node_by_id(self, session: AsyncSession, node_id: int) -> Optional[FileNode]:
        result = await session.execute(
            select(FileNode)
            .options(selectinload(FileNode.chunks))
            .where(FileNode.id == node_id)
        )
        return result.scalar_one_or_none()

    async def list_directory(
        self, session: AsyncSession, parent_id: Optional[int] = None, path: Optional[str] = None, include_trash: bool = False
    ) -> List[FileNode]:
        if parent_id is None and path is not None:
            parent_node = await self.get_node_by_path(session, path)
            if not parent_node:
                return []
            parent_id = parent_node.id
        elif parent_id is None and path is None:
            # Default to root
            root = await self.get_node_by_path(session, "/")
            if not root:
                return []
            parent_id = root.id

        query = select(FileNode).where(
            FileNode.parent_id == parent_id,
            FileNode.is_trash == include_trash
        ).order_by(
            FileNode.is_directory.desc(),
            FileNode.name.asc()
        )
        result = await session.execute(query)
        return list(result.scalars().all())

    async def create_directory(self, session: AsyncSession, path: str) -> FileNode:
        clean_path = normalize_path(path)
        if clean_path == "/":
            root = await self.get_node_by_path(session, "/")
            if root:
                return root
            root = FileNode(name="", path="/", is_directory=True, size=0, mime_type="inode/directory")
            session.add(root)
            await session.commit()
            return root

        existing = await self.get_node_by_path(session, clean_path)
        if existing:
            return existing

        # Ensure root directory exists
        root = await self.get_node_by_path(session, "/")
        if not root:
            root = FileNode(parent_id=None, name="", path="/", is_directory=True, size=0, mime_type="inode/directory")
            session.add(root)
            await session.flush()
        parent_id = root.id

        parts = [p for p in clean_path.split("/") if p]
        current_path = ""

        for part in parts:
            current_path += "/" + part
            node = await self.get_node_by_path(session, current_path)
            if not node:
                node = FileNode(
                    parent_id=parent_id,
                    name=part,
                    path=current_path,
                    is_directory=True,
                    size=0,
                    mime_type="inode/directory",
                )
                session.add(node)
                await session.flush()
            parent_id = node.id

        await session.commit()
        return node

    async def create_file_node(
        self,
        session: AsyncSession,
        parent_path: str,
        filename: str,
        size: int,
        mime_type: str = "application/octet-stream",
        sha256_hash: Optional[str] = None,
        file_key: Optional[bytes] = None,
    ) -> FileNode:
        parent_dir = await self.create_directory(session, parent_path)
        file_path = normalize_path(f"{parent_dir.path}/{filename}")

        # Check if file already exists
        existing = await self.get_node_by_path(session, file_path)
        if existing:
            # Overwrite metadata and clear old chunks
            existing.size = size
            existing.mime_type = mime_type
            existing.sha256_hash = sha256_hash
            existing.is_trash = False
            # Remove old chunks
            await session.execute(delete(FileChunk).where(FileChunk.node_id == existing.id))
            file_node = existing
        else:
            file_node = FileNode(
                parent_id=parent_dir.id,
                name=filename,
                path=file_path,
                is_directory=False,
                size=size,
                mime_type=mime_type,
                sha256_hash=sha256_hash,
                is_trash=False,
            )
            session.add(file_node)
            await session.flush()

        # Handle encryption key wrapping
        if file_key is not None:
            wrapped_key, iv = self.crypto_engine.wrap_file_key(file_key)
            file_node.encrypted_cek = wrapped_key
            file_node.cek_iv = iv

        await session.commit()
        return file_node

    async def add_chunk_record(
        self,
        session: AsyncSession,
        node_id: int,
        chunk_index: int,
        tg_file_id: str,
        tg_message_id: int,
        plaintext_size: int,
        encrypted_size: int,
        iv: bytes,
        tag: bytes,
        sha256_hash: str,
    ) -> FileChunk:
        chunk = FileChunk(
            node_id=node_id,
            chunk_index=chunk_index,
            tg_file_id=tg_file_id,
            tg_message_id=tg_message_id,
            plaintext_size=plaintext_size,
            encrypted_size=encrypted_size,
            iv=iv,
            tag=tag,
            sha256_hash=sha256_hash,
        )
        session.add(chunk)
        await session.commit()
        return chunk

    async def delete_node(self, session: AsyncSession, node_id: int, permanent: bool = False) -> List[FileChunk]:
        """
        Deletes a node. If permanent=False, marks is_trash=True.
        If permanent=True, removes from DB and returns chunks for Telegram deletion.
        """
        node = await self.get_node_by_id(session, node_id)
        if not node:
            return []

        chunks_to_purge: List[FileChunk] = []

        if not permanent:
            node.is_trash = True
            # Recursively mark children
            if node.is_directory:
                await session.execute(
                    update(FileNode)
                    .where(FileNode.path.startswith(node.path + "/"))
                    .values(is_trash=True)
                )
            await session.commit()
        else:
            if node.is_directory:
                # Find all descendant nodes
                desc_res = await session.execute(
                    select(FileNode)
                    .options(selectinload(FileNode.chunks))
                    .where(FileNode.path.startswith(node.path + "/"))
                )
                descendants = desc_res.scalars().all()
                for d in descendants:
                    chunks_to_purge.extend(d.chunks)
                    await session.delete(d)

            chunks_to_purge.extend(node.chunks)
            await session.delete(node)
            await session.commit()

        return chunks_to_purge

    async def restore_from_trash(self, session: AsyncSession, node_id: int):
        node = await self.get_node_by_id(session, node_id)
        if node:
            node.is_trash = False
            if node.is_directory:
                await session.execute(
                    update(FileNode)
                    .where(FileNode.path.startswith(node.path + "/"))
                    .values(is_trash=False)
                )
            await session.commit()

    async def rename_node(self, session: AsyncSession, node_id: int, new_name: str) -> Optional[FileNode]:
        node = await self.get_node_by_id(session, node_id)
        if not node or node.path == "/":
            return None

        old_path = node.path
        parent_path = "/" + "/".join([p for p in old_path.split("/")[:-1] if p])
        new_path = normalize_path(f"{parent_path}/{new_name}")

        node.name = new_name
        node.path = new_path

        # If directory, rename all descendants' paths
        if node.is_directory:
            desc_res = await session.execute(
                select(FileNode).where(FileNode.path.startswith(old_path + "/"))
            )
            for d in desc_res.scalars().all():
                d.path = new_path + d.path[len(old_path):]

        await session.commit()
        return node

    async def move_node(self, session: AsyncSession, node_id: int, target_dir_id: int) -> Optional[FileNode]:
        node = await self.get_node_by_id(session, node_id)
        target_dir = await self.get_node_by_id(session, target_dir_id)
        if not node or not target_dir or not target_dir.is_directory or node.path == "/":
            return None

        old_path = node.path
        new_path = normalize_path(f"{target_dir.path}/{node.name}")

        node.parent_id = target_dir.id
        node.path = new_path

        if node.is_directory:
            desc_res = await session.execute(
                select(FileNode).where(FileNode.path.startswith(old_path + "/"))
            )
            for d in desc_res.scalars().all():
                d.path = new_path + d.path[len(old_path):]

        await session.commit()
        return node

    async def get_breadcrumbs(self, session: AsyncSession, node_id: int) -> List[Dict[str, Any]]:
        breadcrumbs = []
        current = await self.get_node_by_id(session, node_id)
        while current:
            breadcrumbs.insert(0, {"id": current.id, "name": current.name or "Root", "path": current.path})
            if not current.parent_id:
                break
            current = await self.get_node_by_id(session, current.parent_id)
        return breadcrumbs

    async def search_nodes(
        self, session: AsyncSession, query: str, is_trash: bool = False
    ) -> List[FileNode]:
        pattern = f"%{query.strip()}%"
        stmt = (
            select(FileNode)
            .where(FileNode.name.ilike(pattern), FileNode.is_trash == is_trash)
            .order_by(FileNode.is_directory.desc(), FileNode.name.asc())
        )
        res = await session.execute(stmt)
        return list(res.scalars().all())

    async def get_storage_stats(self, session: AsyncSession) -> Dict[str, Any]:
        total_files = await session.scalar(
            select(func.count(FileNode.id)).where(FileNode.is_directory == False, FileNode.is_trash == False)
        ) or 0
        total_dirs = await session.scalar(
            select(func.count(FileNode.id)).where(FileNode.is_directory == True, FileNode.is_trash == False)
        ) or 0
        total_bytes = await session.scalar(
            select(func.sum(FileNode.size)).where(FileNode.is_directory == False, FileNode.is_trash == False)
        ) or 0
        total_chunks = await session.scalar(select(func.count(FileChunk.id))) or 0
        trash_files = await session.scalar(
            select(func.count(FileNode.id)).where(FileNode.is_trash == True)
        ) or 0

        return {
            "total_files": total_files,
            "total_directories": total_dirs,
            "total_bytes": total_bytes,
            "total_chunks": total_chunks,
            "trash_items": trash_files,
        }
