"""Monotonic IDs, including legacy SQLite tables that may recycle row IDs."""
from sqlalchemy import select, func
from database.models import FileNode, SystemMetadata


async def allocate_node_id(session):
    # Callers hold the namespace write lock (bootstrap is offline/single-process).
    counter = await session.get(SystemMetadata, "last_node_id")
    highest = await session.scalar(select(func.max(FileNode.id))) or 0
    identifier = max(highest, int(counter.value) if counter else 0) + 1
    if counter:
        counter.value = str(identifier)
    else:
        session.add(SystemMetadata(key="last_node_id", value=str(identifier)))
    await session.flush()
    return identifier
