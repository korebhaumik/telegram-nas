# Telegram-NAS

Personal NAS with a Python storage engine, Telegram blob storage, a Next.js dashboard, WebDAV, and a local-folder watcher.

**Encryption runs in the engine, not in your browser.** Telegram receives encrypted blobs in encrypted modes, but the engine knows the master password and serves decrypted files. Trust the host and use HTTPS remotely. This is not browser-side end-to-end or zero-knowledge encryption. Telegram's availability, quotas, and retention policies still apply; storage is not guaranteed unlimited. Files sent directly to the bot already pass through Telegram as plaintext attachments before the engine encrypts its storage copy.

## Safety improvements

- Shared, staged uploads for REST, WebDAV, bot, and watcher; failed or competing replacements cannot publish partial data or destroy the prior version.
- Per-file keys, verified chunks, immutable reader snapshots, and renewable read leases during overwrites/deletion.
- Reference-aware, durable remote cleanup, including copies and retained recovery snapshots.
- Validated filesystem paths, root/cycle protection, atomic moves, recursive WebDAV COPY, and independent trash batches.
- Authenticated, versioned recovery headers containing salt and KDF parameters; offline transactional restoration.
- Dashboard authentication, server-scoped sessions, read-only media tokens, sanitized Markdown, isolated active-content downloads, and stale-request cancellation.
- Hosted-compatible **19 MiB** chunks: Telegram's hosted **download** limit is 20 MB, despite its larger upload limit.
- Encrypted chunks are sealed as 1 MiB segments, so downloads stream verified data as it arrives and a seek or range read fetches only the segments it needs. Files uploaded before this change keep their original format and stay readable.

## Install and run

Requires macOS/Linux, Python 3.10+, and Bun for the dashboard.

```sh
cd nas-engine
uv sync
cp .env.example .env
chmod 600 .env
```

Alternatively create a virtual environment and install `requirements.txt` with pip. Fill in `.env`:

- Bot token from BotFather. Storage can be a private channel (bot administrator with posting permission), a group allowing the bot to send documents, or your private conversation with the bot. For private user storage, open the bot and press **Start** first; use your numeric user/chat ID. Bots cannot write to your Telegram **Saved Messages**.
- Original numeric storage channel ID and your Telegram admin user ID. Missing admin ID disables bot access.
- Unique master, dashboard, and WebDAV passwords of at least 12 characters. Default/example passwords are rejected for new vaults and dashboard/WebDAV access. An existing vault may retain a weak original master password only when its cryptographic keys verify; startup warns instead of requiring a password change that would make existing files unreadable.
- Leave `NAS_ENCRYPTION_SALT` empty for a **new** vault. Existing vaults must keep their original parameters.

```sh
uv run python main.py
```

The API binds to `127.0.0.1:8080` by default. One engine process/worker is supported; a vault lock also excludes offline maintenance while the server is running. `TELEGRAM_MOCK_MODE=true` is explicitly local test storage, never a production fallback.

### Dashboard

```sh
cd frontend
bun install
bun run dev
```

Open `http://localhost:3000`; dashboard authentication is disabled by default for local use. To enable it, set `WEB_AUTH_ENABLED=true` and configure `WEB_USERNAME` / `WEB_PASSWORD`, then log in using the server connection control. Sessions are tab-local and scoped to the server; log in again after expiry, engine restart, or changing credentials.

Development proxies `/api` to `http://127.0.0.1:8080`. For a different backend, configure `NEXT_PUBLIC_API_URL` and allow the exact dashboard origin in `CORS_ORIGINS`. `BACKEND_URL` can separately configure the Next.js API proxy; when using that alone, specify the actual backend URL in the dashboard before copying Finder's URL.

For a dashboard served directly by the engine:

```sh
cd frontend
bun run build:export
```

The backend serves `frontend/out`, including PDF workers and static assets. Static exports do not contain a Next.js API proxy. Serve them through the backend or configure a reachable `NEXT_PUBLIC_API_URL` before building.

### Finder / WebDAV

Use Finder → Connect to Server (`Cmd+K`) → `http://127.0.0.1:8080/webdav`, with `WEBDAV_USERNAME` / `WEBDAV_PASSWORD`.

`WEBDAV_STANDALONE_PORT=true` instead starts a **loopback-only** service on port 8081. Remote clients need an explicit tunnel; the dashboard does not advertise that loopback URL as remotely reachable. Finder metadata/resource-fork files are deliberately ignored rather than uploaded.

### Large bot attachments (self-hosted Bot API)

Telegram's hosted Bot API lets bots download files of at most 20 MB, so the admin bot rejects larger attachments; send those through the dashboard instead. To accept bigger files, run Telegram's [`telegram-bot-api`](https://github.com/tdlib/telegram-bot-api) server in `--local` mode with your own `api_id`/`api_hash`, and point the engine at it:

```sh
TELEGRAM_API_BASE_URL=http://127.0.0.1:8081
TELEGRAM_LOCAL_FILES_DIR=/var/lib/telegram-bot-api   # the server's --dir, mounted at the same path for the engine
BOT_ATTACHMENT_MAX_MB=1024
```

In `--local` mode the server returns file paths on its own disk instead of download URLs; the engine reads them only from inside `TELEGRAM_LOCAL_FILES_DIR`. Attachments still stream to a temporary file, never fully into memory. With the hosted API, `BOT_ATTACHMENT_MAX_MB` is capped at 19. Log the bot out of the hosted API once (`logOut`) before switching servers, as Telegram requires.

### Remote access

Enable authentication with `WEB_AUTH_ENABLED=true`, set unique credentials, terminate HTTPS at a trusted reverse proxy, and configure exact CORS origins. Remote dashboard login refuses plain HTTP, including LAN `.local` names. Forward WebDAV methods and its `Destination` header correctly. Do not publicly expose an unauthenticated engine through the frontend's proxy. The minimal `/api/system/health` readiness endpoint is always public; files, stats, and mutations are protected when authentication is enabled.

### Docker deployment

`nas-engine/Dockerfile` installs the exact versions in `uv.lock` (no test packages), runs as the unprivileged user `nas` (UID/GID 10001), and keeps all state in the `/app/data` volume. Its healthcheck calls `/api/system/health`, so the container reports unhealthy while Telegram is unreachable.

```bash
docker build -t telegram-nas nas-engine
docker run -d --name telegram-nas -p 8080:8080 --env-file nas-engine/.env -v telegram-nas-data:/app/data telegram-nas
```

Volumes created by older images were written as root. Before starting the new image on one, change its owner once:

```bash
docker run --rm -v telegram-nas-data:/app/data alpine chown -R 10001:10001 /app/data
```

For a host bind mount, run `sudo chown -R 10001:10001 <host-path>` instead. On Northflank or another platform with a persistent disk, run the same `chown` from a one-off root job, or the engine will fail to open its database.

## Existing-vault upgrade: preserve data first

1. Stop the engine. Copy the **entire vault**, database, original salt file, crypto settings, and cache to independent storage. The database runs in SQLite WAL mode: a clean stop folds `telegram_nas.db-wal` back into the database, but if those `-wal`/`-shm` files exist, copy them together with it. Protect the master password and retain the original bot identity/channel.
2. Configure strong dashboard/WebDAV credentials. Do **not** change the master password, salt, encryption mode, or KDF iterations on an existing vault.
3. Legacy databases with remote chunks require verification of their original bot/channel, then `CONFIRM_LEGACY_STORAGE_IDENTITY=true` for the one-time binding. Subsequent identity changes are rejected to prevent deleting unrelated channel messages. Remove that flag after upgrading.
4. Run the offline audit before restarting:

```sh
cd nas-engine
uv run python main.py audit
# Explicitly contacts Telegram and decrypts/verifies file contents:
uv run python main.py audit --remote
# Replace a recoverable oversized file with safe chunks:
uv run python main.py rechunk NODE_ID
```

**Do not clear the old cache.** Legacy chunks above the hosted 20 MB limit may only be recoverable from it. They are pinned against automatic eviction/clearing and can temporarily exceed the cache limit. Rechunk every affected file while cached data still exists, then verify cache-free downloads using a separate temporary cache directory. If neither cache nor remote download is available, software cannot reconstruct missing bytes.

Schema upgrades are additive; restore requires explicit replacement for a populated vault. Audit reports corruption but does not guess how to repair pre-existing invalid trees. Keep your raw backup until real Telegram and Finder checks pass. Close/reload old dashboard tabs after upgrading or restoring. Use only one writable engine for a vault; do not mutate a restored replica while the original engine still owns the same remote blobs.

## Recovery backups

Stop the engine before offline CLI maintenance:

```sh
uv run python main.py backup
# Download the encrypted manifest document from your Telegram channel:
uv run python main.py restore /absolute/path/to/nas_manifest.enc
# Only after independently saving the target vault:
uv run python main.py restore /absolute/path/to/nas_manifest.enc --replace
```

New manifests are authenticated even when file encryption mode is `none`. Restoration authenticates/validates before replacement, restores original salt/key metadata, and preserves node IDs and parent ordering. Configure the original bot identity, storage channel, encryption mode/KDF, and master password. Clear a conflicting explicit salt; the authenticated header supplies the original one. Older manifests may still require the original salt and explicit legacy identity confirmation. Unsigned legacy plaintext manifests are rejected by default; `--allow-legacy-plaintext` is an explicitly unsafe compatibility opt-in for plaintext vaults, only after independently saving the target vault.

`BACKUP_INTERVAL_HOURS` optionally enables periodic backups. Snapshot references protect their blobs even when files are later deleted. Retain the printed snapshot/file/message IDs. Release an obsolete snapshot deliberately with `python main.py forget-backup SNAPSHOT_ID`; it is then **no longer guaranteed recoverable**. Telegram may refuse physical deletion of messages older than 48 hours; cleanup retries with backoff, while logical deletion remains effective. Backup blobs/metadata remain retained until explicitly released. Manifests above the hosted safe download limit are currently rejected; split-manifest backup support remains follow-up work.

Telegram cannot atomically commit a document together with the local database. An upload acknowledged ambiguously or a crash immediately after remote delivery can leave an unreferenced remote blob. Publication remains atomic and prior content remains intact; physical garbage collection cannot guarantee removal of an unknown message ID.

## Validation

```sh
cd nas-engine && .venv/bin/python -m pytest -q
cd ../frontend && bun run test && bun run typecheck && bun run lint && bun run build:export
```

Tests use temporary vaults/caches, explicit mock Telegram, and no real `.env`. See [the remediation/acceptance checklist](docs/SAFETY_FIXES.md). Automated checks are not a certification of live Telegram behavior or macOS Finder interoperability.
