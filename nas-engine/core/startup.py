"""Read-only compatibility checks; never rotate a vault's encryption password."""
import sqlite3
from pathlib import Path
from urllib.parse import quote


def existing_vault_unlocks(crypto, settings):
    url = settings.DATABASE_URL
    if not url.startswith("sqlite+aiosqlite:///") or url.endswith(":memory:"):
        return False
    path = Path(url.removeprefix("sqlite+aiosqlite:///")).expanduser().resolve()
    if not path.is_file():
        return False
    try:
        with sqlite3.connect(f"file:{quote(str(path))}?mode=ro", uri=True) as connection:
            rows = connection.execute(
                "SELECT encrypted_cek, cek_iv FROM file_nodes WHERE is_directory=0"
            ).fetchall()
            if not rows:
                return False
            check = connection.execute(
                "SELECT value FROM system_metadata WHERE key='key_check'"
            ).fetchone()
            if check:
                crypto.verify_password_check(check[0])
                return True
            wrapped = [(key, iv) for key, iv in rows if key]
            if not wrapped:
                return False  # No authenticated proof of the legacy password.
            for key, iv in wrapped:
                crypto.unwrap_file_key(key, iv)
            return True
    except (sqlite3.Error, ValueError, TypeError):
        return False
    except Exception:
        # Authentication errors fail closed; retain the original vault untouched.
        return False
