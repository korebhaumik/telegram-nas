from datetime import datetime, timezone
from typing import List, Optional
from sqlalchemy import (
    Column,
    Integer,
    BigInteger,
    String,
    Boolean,
    DateTime,
    ForeignKey,
    LargeBinary,
    Text,
    Index,
)
from sqlalchemy.orm import declarative_base, relationship

Base = declarative_base()


class FileNode(Base):
    """
    Represents a virtual file or directory in the Telegram-NAS.
    """
    __tablename__ = "file_nodes"

    id = Column(Integer, primary_key=True, autoincrement=True)
    parent_id = Column(Integer, ForeignKey("file_nodes.id", ondelete="CASCADE"), nullable=True, index=True)
    name = Column(String(255), nullable=False)
    path = Column(String(1024), nullable=False, unique=True, index=True)
    is_directory = Column(Boolean, default=False, nullable=False)
    size = Column(BigInteger, default=0, nullable=False)
    mime_type = Column(String(128), default="application/octet-stream", nullable=False)
    sha256_hash = Column(String(64), nullable=True)

    # Content Encryption Key (wrapped by Master Key)
    encrypted_cek = Column(LargeBinary, nullable=True)
    cek_iv = Column(LargeBinary, nullable=True)

    is_trash = Column(Boolean, default=False, nullable=False, index=True)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False)
    updated_at = Column(
        DateTime,
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
        nullable=False,
    )

    # Relationships
    parent = relationship("FileNode", remote_side=[id], backref="children")
    chunks = relationship(
        "FileChunk",
        back_populates="node",
        cascade="all, delete-orphan",
        order_by="FileChunk.chunk_index",
    )

    def to_dict(self):
        chunks_count = len(self.chunks) if "chunks" in self.__dict__ and self.chunks is not None else 0
        return {
            "id": self.id,
            "parent_id": self.parent_id,
            "name": self.name,
            "path": self.path,
            "is_directory": self.is_directory,
            "size": self.size,
            "mime_type": self.mime_type,
            "sha256_hash": self.sha256_hash,
            "is_trash": self.is_trash,
            "created_at": self.created_at.isoformat() if self.created_at else None,
            "updated_at": self.updated_at.isoformat() if self.updated_at else None,
            "chunks_count": chunks_count,
        }


class FileChunk(Base):
    """
    Represents an encrypted segment of a file stored in Telegram.
    """
    __tablename__ = "file_chunks"

    id = Column(Integer, primary_key=True, autoincrement=True)
    node_id = Column(Integer, ForeignKey("file_nodes.id", ondelete="CASCADE"), nullable=False, index=True)
    chunk_index = Column(Integer, nullable=False)
    tg_file_id = Column(String(256), nullable=True)
    tg_message_id = Column(Integer, nullable=True)
    plaintext_size = Column(Integer, nullable=False)
    encrypted_size = Column(Integer, nullable=False)
    iv = Column(LargeBinary, nullable=False)
    tag = Column(LargeBinary, nullable=False)
    sha256_hash = Column(String(64), nullable=False)

    node = relationship("FileNode", back_populates="chunks")

    __table_args__ = (
        Index("idx_node_chunk", "node_id", "chunk_index", unique=True),
    )


class SystemMetadata(Base):
    """
    Persistent key-value system settings (e.g. encryption salt, manifest version).
    """
    __tablename__ = "system_metadata"

    key = Column(String(64), primary_key=True)
    value = Column(Text, nullable=False)
    updated_at = Column(
        DateTime,
        default=lambda: datetime.now(timezone.utc),
        onupdate=lambda: datetime.now(timezone.utc),
        nullable=False,
    )
