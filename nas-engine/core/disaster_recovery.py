"""Versioned, authenticated manifests recoverable without a pre-existing salt."""
import json
import struct
from datetime import datetime
from sqlalchemy import select, delete, update
from uuid import uuid4
import logging
from sqlalchemy.orm import joinedload
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from config import settings
from database.session import async_session_factory, init_db
from database.models import FileNode, FileChunk, SystemMetadata, UploadJob, RemoteCleanup, SyncEntry, BackupReference, ReadLease
from core.crypto import CryptoEngine, get_crypto_engine, persist_salt
from core.vfs import normalize_path, VFSError, VirtualFileSystem
from telegram_driver.client import TelegramStorageClient

MAGIC = b"TNAS2\x00"


class DisasterRecovery:
    def __init__(self, crypto_engine=None):
        self.crypto = crypto_engine or get_crypto_engine()
        self.tg_client = TelegramStorageClient()

    async def generate_manifest_data(self, snapshot_id=None):
        async with async_session_factory() as session:
            if snapshot_id:
                await session.execute(update(FileNode).where(FileNode.path == "/").values(revision=FileNode.revision))
            # One SQL statement, hence one SQLite read snapshot for nodes and chunks.
            nodes = (await session.execute(select(FileNode).options(joinedload(FileNode.chunks)))).unique().scalars().all()
            output = []
            for n in nodes:
                item = n.to_dict()
                item.update({"encrypted_cek": n.encrypted_cek.hex() if n.encrypted_cek is not None else None,
                             "cek_iv": n.cek_iv.hex() if n.cek_iv is not None else None,
                             "original_path": n.original_path, "trash_origin": n.trash_origin,
                             "chunks": [{key: getattr(c, key) for key in ("chunk_index", "tg_file_id", "tg_message_id", "plaintext_size", "encrypted_size", "sha256_hash", "format_version")} |
                                        {"iv": c.iv.hex(), "tag": c.tag.hex()} for c in n.chunks]})
                output.append(item)
            retained = list((await session.scalars(select(BackupReference))).all())
            if snapshot_id:
                blobs = {c.tg_file_id: c.tg_message_id for n in nodes for c in n.chunks}
                for file_id, message_id in blobs.items():
                    reference = BackupReference(snapshot_id=snapshot_id, tg_file_id=file_id, tg_message_id=message_id)
                    session.add(reference)
                    retained.append(reference)
            counter = await session.get(SystemMetadata, "last_node_id")
            last_id = max(max((n.id for n in nodes), default=0), int(counter.value) if counter else 0)
            data = {"version": 2, "nodes": output, "storage_identity": settings.storage_identity, "last_node_id": last_id,
                    "retained_blobs": [{"snapshot_id": r.snapshot_id, "tg_file_id": r.tg_file_id, "tg_message_id": r.tg_message_id} for r in retained]}
            self.validate(data, self.crypto)
            if snapshot_id:
                await session.commit()
            return data

    def encode_manifest(self, manifest):
        import secrets
        header = {"version": 2, "salt": self.crypto.salt_hex, "mode": self.crypto.mode,
                  "iterations": self.crypto.pbkdf2_iterations, "backup_iterations": 100_000}
        encoded = json.dumps(header, sort_keys=True, separators=(",", ":")).encode()
        prefix = MAGIC + struct.pack(">I", len(encoded)) + encoded
        key = CryptoEngine._derive_key(self.crypto._password.encode(), self.crypto.salt, iterations=header["backup_iterations"])
        iv = secrets.token_bytes(12)
        return prefix + iv + AESGCM(key).encrypt(iv, json.dumps(manifest).encode(), prefix)

    def decode_manifest(self, payload):
        if not payload.startswith(MAGIC):
            # Legacy manifests require the original externally configured salt.
            data = json.loads(self.crypto.decrypt_payload_self_contained(payload))
            if data.get("salt") != self.crypto.salt_hex:
                raise ValueError("Legacy backup requires its original salt")
            return data, self.crypto
        if len(payload) < len(MAGIC) + 4:
            raise ValueError("Truncated manifest")
        header_size = struct.unpack(">I", payload[len(MAGIC):len(MAGIC)+4])[0]
        offset = len(MAGIC) + 4 + header_size
        if header_size > 4096 or len(payload) < offset + 28:
            raise ValueError("Invalid manifest header")
        header = json.loads(payload[len(MAGIC)+4:offset])
        if header.get("version") != 2 or header.get("mode") not in ("aes_256", "aes_128", "none"):
            raise ValueError("Unsupported manifest format")
        if not 1 <= header.get("iterations", 0) <= 10_000_000 or not 100_000 <= header.get("backup_iterations", 0) <= 10_000_000:
            raise ValueError("Invalid KDF parameters")
        salt = bytes.fromhex(header["salt"])
        if len(salt) != 16:
            raise ValueError("Invalid salt")
        key = CryptoEngine._derive_key(self.crypto._password.encode(), salt, iterations=header["backup_iterations"])
        raw = AESGCM(key).decrypt(payload[offset:offset+12], payload[offset+12:], payload[:offset])
        crypto = CryptoEngine(self.crypto._password, salt=salt, mode=header["mode"], iterations=header["iterations"])
        return json.loads(raw), crypto

    async def backup_to_telegram(self):
        delivery_attempted = False
        try:
            self.last_snapshot_id = uuid4().hex
            try:
                payload = self.encode_manifest(await self.generate_manifest_data(self.last_snapshot_id))
                if len(payload) > 19 * 1024 * 1024:
                    raise ValueError("Manifest exceeds hosted download limit; split-backup support is required")
            except BaseException:
                # No document has been sent yet: release reservations and requeue
                # any blobs concurrently deleted while the snapshot was staged.
                async with async_session_factory() as session:
                    fs = VirtualFileSystem(self.crypto)
                    await fs.lock_namespace(session)
                    refs = list((await session.scalars(select(BackupReference).where(BackupReference.snapshot_id == self.last_snapshot_id))).all())
                    await fs.queue_cleanup(session, refs)
                    await session.execute(delete(BackupReference).where(BackupReference.snapshot_id == self.last_snapshot_id))
                    await session.commit()
                raise
            delivery_attempted = True
            file_id, message_id = await self.tg_client.upload_chunk(payload, "nas_manifest.enc", "Encrypted NAS recovery manifest")
            async with async_session_factory() as session:
                session.add(BackupReference(snapshot_id=self.last_snapshot_id, tg_file_id=file_id, tg_message_id=message_id))
                await session.commit()
            try:
                await self.tg_client.pin_message(message_id)
            except Exception:
                logging.getLogger(__name__).warning("Backup uploaded but pinning failed; retain its file/message IDs")
            return file_id, message_id
        except BaseException:
            if delivery_attempted:
                logging.getLogger(__name__).warning("Backup delivery/recording failed; snapshot %s remains reserved. Inspect the channel before forgetting it.", self.last_snapshot_id)
            raise
        finally:
            await self.tg_client.close()

    def validate(self, data, crypto):
        if data.get("version") not in (2, "1.0") or not isinstance(data.get("nodes"), list):
            raise ValueError("Unsupported manifest version")
        nodes = data["nodes"]
        by_id = {n["id"]: n for n in nodes}
        if len(by_id) != len(nodes) or any(not isinstance(i, int) or i <= 0 for i in by_id):
            raise ValueError("Duplicate or invalid node ID")
        last_id = data.get("last_node_id", max(by_id, default=0))
        if type(last_id) is not int or last_id < max(by_id, default=0) or last_id >= 2**63-1:
            raise ValueError("Invalid node ID high-water mark")
        paths = set()
        for n in nodes:
            from core.vfs import validate_name
            if type(n["is_directory"]) is not bool or type(n["size"]) is not int or n["size"] < 0:
                raise ValueError("Invalid node type or size")
            if n["path"] != "/":
                validate_name(n["name"])
            if normalize_path(n["path"]) != n["path"] or n["path"] in paths:
                raise ValueError("Duplicate or noncanonical path")
            paths.add(n["path"])
            if n["path"] == "/":
                if n["parent_id"] is not None or not n["is_directory"] or n.get("is_trash"):
                    raise ValueError("Invalid Root")
            else:
                parent = by_id.get(n["parent_id"])
                if not parent or not parent["is_directory"]:
                    raise ValueError("Missing or non-directory parent")
                if not n.get("is_trash") and (parent.get("is_trash") or normalize_path(parent["path"] + "/" + n["name"]) != n["path"]):
                    raise ValueError("Parent/path mismatch")
            seen, current = set(), n
            while current:
                if current["id"] in seen:
                    raise ValueError("Parent cycle")
                seen.add(current["id"])
                current = by_id.get(current["parent_id"])
            chunks = sorted(n.get("chunks", []), key=lambda c: c["chunk_index"])
            if [c["chunk_index"] for c in chunks] != list(range(len(chunks))) or sum(c["plaintext_size"] for c in chunks) != n["size"]:
                raise ValueError("Incomplete chunk manifest")
            if n["is_directory"] and chunks:
                raise ValueError("Directory contains chunks")
            if n.get("encrypted_cek") is not None:
                crypto.unwrap_file_key(bytes.fromhex(n["encrypted_cek"]), bytes.fromhex(n["cek_iv"]))
            for c in chunks:
                if len(bytes.fromhex(c["iv"])) != 12 or len(bytes.fromhex(c["tag"])) != 16 or c["plaintext_size"] <= 0 or not c["tg_file_id"]:
                    raise ValueError("Invalid chunk metadata")
        references = data.get("retained_blobs", [])
        seen_refs = set()
        for r in references:
            identity = (r["snapshot_id"], r["tg_file_id"])
            if identity in seen_refs or len(r["snapshot_id"]) > 64 or len(r["tg_file_id"]) > 256:
                raise ValueError("Invalid retained backup reference")
            seen_refs.add(identity)
        if "/" not in paths:
            raise ValueError("Missing Root")
        # Parent-first order even when archived paths have unrelated string lengths.
        def depth(n):
            return 0 if n["parent_id"] is None else 1 + depth(by_id[n["parent_id"]])
        return sorted(nodes, key=depth)

    async def restore_from_payload(self, payload, *, replace=False, allow_legacy_plaintext=False):
        if not payload.startswith(MAGIC) and payload[:12] == bytes(12) and not allow_legacy_plaintext:
            raise ValueError("Unauthenticated legacy backup rejected; explicit --allow-legacy-plaintext is required after independently saving the vault")
        data, recovered = self.decode_manifest(payload)
        nodes = self.validate(data, recovered)
        if any(n.get("chunks") for n in nodes) and not settings.TELEGRAM_MOCK_MODE and settings.storage_identity["bot_id"] is None:
            raise ValueError("Configure the original Telegram bot token before restoring remote chunks")
        identity = data.get("storage_identity")
        if identity is not None and identity != settings.storage_identity:
            raise ValueError("Restore requires the original Telegram bot identity and storage channel")
        if identity is None and any(n.get("chunks") for n in nodes) and not settings.TELEGRAM_MOCK_MODE and not settings.CONFIRM_LEGACY_STORAGE_IDENTITY:
            raise ValueError("Verify the legacy backup's original bot/channel and set CONFIRM_LEGACY_STORAGE_IDENTITY=true")
        if settings.NAS_ENCRYPTION_SALT and settings.NAS_ENCRYPTION_SALT != recovered.salt_hex:
            raise ValueError("Configured salt conflicts with backup; clear NAS_ENCRYPTION_SALT before restore")
        if recovered.mode != self.crypto.mode or recovered.pbkdf2_iterations != self.crypto.pbkdf2_iterations:
            raise ValueError(f"Before restore set ENCRYPTION_MODE={recovered.mode} and PBKDF2_ITERATIONS={recovered.pbkdf2_iterations} to match this authenticated backup")
        await init_db(validate_crypto=not replace)
        async with async_session_factory() as session:
            existing = list((await session.scalars(select(FileNode))).all())
            old_counter = await session.get(SystemMetadata, "last_node_id")
            last_id = max(int(old_counter.value) if old_counter else 0, max((n.id for n in existing), default=0),
                          data.get("last_node_id", 0), max((n["id"] for n in nodes), default=0))
            old_binding = await session.get(SystemMetadata, "storage_identity")
            same_storage = (json.loads(old_binding.value) == settings.storage_identity) if old_binding else (settings.TELEGRAM_MOCK_MODE or settings.CONFIRM_LEGACY_STORAGE_IDENTITY)
            retained = list((await session.scalars(select(BackupReference))).all()) if same_storage else []
            references = {(r.snapshot_id, r.tg_file_id): {"snapshot_id": r.snapshot_id, "tg_file_id": r.tg_file_id, "tg_message_id": r.tg_message_id} for r in retained}
            references.update({(r["snapshot_id"], r["tg_file_id"]): r for r in data.get("retained_blobs", [])})
            if not replace and any(n.path not in ("/", "/Inbox") or not n.is_directory for n in existing):
                raise ValueError("Vault is not empty. Use explicit replace mode after saving a backup")
            if await session.scalar(select(UploadJob.id).where(UploadJob.status != "complete").limit(1)):
                raise ValueError("Pending uploads exist; restore must run with the server stopped")
            if not same_storage:
                await session.execute(delete(RemoteCleanup))
            for model in (FileChunk, SyncEntry, UploadJob, BackupReference, ReadLease):
                await session.execute(delete(model))
            # Self-FK-safe leaf-first removal.
            old_by_id = {n.id: n for n in existing}
            def old_depth(n, seen=None):
                seen = set() if seen is None else seen
                if n.id in seen:
                    raise ValueError("Existing vault has a parent cycle")
                seen.add(n.id)
                return 0 if n.parent_id not in old_by_id else 1 + old_depth(old_by_id[n.parent_id], seen)
            for n in sorted(existing, key=old_depth, reverse=True):
                await session.execute(delete(FileNode).where(FileNode.id == n.id))
            for item in nodes:
                values = {k: item[k] for k in ("id", "parent_id", "name", "path", "is_directory", "size", "mime_type", "sha256_hash", "is_trash") if k in item}
                values.update({k: item.get(k) for k in ("original_path", "trash_origin")})
                values["revision"] = item.get("revision", 0)
                values["chunks_count"] = len(item.get("chunks", []))
                values["mime_type"] = item.get("mime_type") or ("inode/directory" if item["is_directory"] else "application/octet-stream")
                for key in ("encrypted_cek", "cek_iv"):
                    values[key] = bytes.fromhex(item[key]) if item.get(key) is not None else None
                for key in ("created_at", "updated_at"):
                    if item.get(key):
                        values[key] = datetime.fromisoformat(item[key])
                session.add(FileNode(**values))
                await session.flush()
                for c in item.get("chunks", []):
                    values = dict(c)
                    values["iv"], values["tag"] = bytes.fromhex(c["iv"]), bytes.fromhex(c["tag"])
                    session.add(FileChunk(node_id=item["id"], **values))
            for reference in references.values():
                session.add(BackupReference(**reference))
            params = json.dumps({"mode": recovered.mode, "iterations": recovered.pbkdf2_iterations, "salt": recovered.salt_hex}, sort_keys=True)
            for key, value in (("encryption_salt", recovered.salt_hex), ("crypto_parameters", params),
                               ("key_check", recovered.make_password_check()),
                               ("storage_identity", json.dumps(settings.storage_identity, sort_keys=True)),
                               ("last_node_id", str(last_id))):
                meta = await session.get(SystemMetadata, key)
                if meta:
                    meta.value = value
                else:
                    session.add(SystemMetadata(key=key, value=value))
            # Salt metadata and imported keys commit together. DB salt is authoritative,
            # so a crash before updating the convenience salt file cannot brick either vault.
            await session.commit()
        self.crypto.__dict__.update(recovered.__dict__)
        try:
            persist_salt(recovered.salt)
        except OSError:
            logging.getLogger(__name__).warning("Restored database committed, but salt mirror update failed; durable database salt is authoritative")
