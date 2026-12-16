"""Keep resident memory low on small hosts (e.g. 512 MB VMs/containers).

glibc's default malloc keeps freed 19 MiB chunk buffers in per-thread arenas
and raises its mmap threshold after the first large free, so RSS ratchets up
and is never returned. Serving large buffers from mmap and capping arenas
returns that memory to the OS as soon as a transfer finishes.
"""
import ctypes
import ctypes.util
import logging
import sys

logger = logging.getLogger(__name__)

_M_TRIM_THRESHOLD = -1
_M_MMAP_THRESHOLD = -3
_M_ARENA_MAX = -8
_libc = None


def _glibc():
    global _libc
    if _libc is None and sys.platform.startswith("linux"):
        try:
            lib = ctypes.CDLL(ctypes.util.find_library("c") or "libc.so.6")
            if hasattr(lib, "mallopt") and hasattr(lib, "malloc_trim"):
                _libc = lib
        except OSError:
            _libc = False
    return _libc or None


def tune_allocator(mmap_threshold=1024 * 1024, arena_max=2):
    """Apply once at startup; a no-op outside glibc (macOS, musl)."""
    libc = _glibc()
    if not libc:
        return False
    ok = all(libc.mallopt(option, value) == 1 for option, value in (
        (_M_MMAP_THRESHOLD, mmap_threshold),
        (_M_TRIM_THRESHOLD, mmap_threshold),
        (_M_ARENA_MAX, arena_max),
    ))
    if not ok:
        logger.warning("glibc mallopt tuning was only partially applied")
    return ok


def release_free_memory():
    """Return free heap pages to the OS (cheap; safe to call periodically)."""
    libc = _glibc()
    if libc:
        libc.malloc_trim(0)
