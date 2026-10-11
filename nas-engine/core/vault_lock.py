"""The vault currently supports one engine process (including offline maintenance)."""
from contextlib import contextmanager
import fcntl
from config import settings


@contextmanager
def vault_lock():
    settings.vault_dir.mkdir(parents=True, exist_ok=True)
    with (settings.vault_dir / ".engine.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError("Vault is already in use. Run one engine worker and stop it before offline maintenance.") from exc
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
