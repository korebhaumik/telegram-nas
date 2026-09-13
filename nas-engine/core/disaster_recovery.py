import json
import logging
from typing import Optional, Dict, Any, Tuple
from sqlalchemy import select
from sqlalchemy.orm import selectinload
from config import settings
from database.session import async_session_factory, init_db
from database.models import FileNode, FileChunk, SystemMetadata
from core.crypto import CryptoEngine
from telegram_driver.client import TelegramStorageClient

logger = logging.getLogger(__name__)


class DisasterRecovery:
    """
    Handles exporting encrypted manifests of the VFS to Telegram,
    and restoring the full filesystem on a new machine from Telegram.
    """

    def __init__(self, crypto_engine: Optional[CryptoEngine] = None):
        self.crypto = crypto_engine or CryptoEngine(
            settings.NAS_MASTER_PASSWORD, salt=settings.NAS_ENCRYPTION_SALT or None
        )
        self.tg_client = TelegramStorageClient()

    async def generate_manifest_data(self) -> dict:
        async with async_session_factory() as session:
            result = await session.execute(
                select(FileNode).options(selectinload(FileNode.chunks))
            )
            nodes = result.scalars().all()

            nodes_data = []
            for n in nodes:
                node_dict = {
                    "id": n.id,
                    "parent_id": n.parent_id,
                    "name": n.name,
                    "path": n.path,
                    "is_directory": n.is_directory,
                    "size": n.size,
                    "mime_type": n.mime_type,
                    "sha256_hash": n.sha256_hash,
                    "encrypted_cek": n.encrypted_cek.hex() if n.encrypted_cek else None,
                    "cek_iv": n.cek_iv.hex() if n.cek_iv else None,
                    "is_trash": n.is_trash,
                    "created_at": n.created_at.isoformat() if n.created_at else None,
                    "updated_at": n.updated_at.isoformat() if n.updated_at else None,
                    "chunks": [
                        {
                            "chunk_index": c.chunk_index,
                            "tg_file_id": c.tg_file_id,
                            "tg_message_id": c.tg_message_id,
                            "plaintext_size": c.plaintext_size,
                            "encrypted_size": c.encrypted_size,
                            "iv": c.iv.hex(),
                            "tag": c.tag.hex(),
                            "sha256_hash": c.sha256_hash,
                        }
                        for c in n.chunks
                    ],
                }
                nodes_data.append(node_dict)

            return {
                "version": "1.0",
                "salt": self.crypto.salt_hex,
                "nodes": nodes_data,
            }

    async def backup_to_telegram(self) -> Tuple[str, int]:
        """Creates encrypted manifest and uploads it as a document to Telegram."""
        manifest = await self.generate_manifest_data()
        raw_json = json.dumps(manifest).encode("utf-8")
        encrypted_payload = self.crypto.encrypt_payload_self_contained(raw_json)

        file_id, msg_id = await self.tg_client.upload_chunk(
            chunk_data=encrypted_payload,
            chunk_name="nas_manifest.enc",
            caption="🔐 Telegram-NAS Disaster Recovery Manifest"
        )
        logger.info("Manifest backup created on Telegram: file_id=%s, msg_id=%s", file_id, msg_id)
        return file_id, msg_id

    async def restore_from_payload(self, encrypted_payload: bytes):
        """Decrypts manifest and restores database entries."""
        decrypted_json = self.crypto.decrypt_payload_self_contained(encrypted_payload)
        data = json.loads(decrypted_json.decode("utf-8"))

        await init_db()

        async with async_session_factory() as session:
            # Reconstruct nodes and chunks
            nodes = data.get("nodes", [])
            # Sort so directories / parents are created first
            nodes.sort(key=lambda x: (x["is_directory"] is False, len(x["path"])))

            for item in nodes:
                # Check if node exists
                res = await session.execute(select(FileNode).where(FileNode.path == item["path"]))
                node = res.scalar_one_or_none()
                if not node:
                    node = FileNode(
                        id=item["id"],
                        parent_id=item["parent_id"],
                        name=item["name"],
                        path=item["path"],
                        is_directory=item["is_directory"],
                        size=item["size"],
                        mime_type=item["mime_type"],
                        sha256_hash=item.get("sha256_hash"),
                        encrypted_cek=bytes.fromhex(item["encrypted_cek"]) if item.get("encrypted_cek") else None,
                        cek_iv=bytes.fromhex(item["cek_iv"]) if item.get("cek_iv") else None,
                        is_trash=item.get("is_trash", False),
                    )
                    session.add(node)
                    await session.flush()

                # Add chunks
                for c in item.get("chunks", []):
                    chunk_res = await session.execute(
                        select(FileChunk).where(FileChunk.node_id == node.id, FileChunk.chunk_index == c["chunk_index"])
                    )
                    if not chunk_res.scalar_one_or_none():
                        chunk = FileChunk(
                            node_id=node.id,
                            chunk_index=c["chunk_index"],
                            tg_file_id=c["tg_file_id"],
                            tg_message_id=c.get("tg_message_id"),
                            plaintext_size=c["plaintext_size"],
                            encrypted_size=c["encrypted_size"],
                            iv=bytes.fromhex(c["iv"]),
                            tag=bytes.fromhex(c["tag"]),
                            sha256_hash=c["sha256_hash"],
                        )
                        session.add(chunk)

            await session.commit()
            logger.info("Database restoration complete. Restored %d nodes.", len(nodes))
