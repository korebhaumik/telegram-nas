# Architecture

Telegram-NAS is a personal NAS. A single Python engine keeps a virtual filesystem in SQLite and stores file contents as encrypted documents in a Telegram chat. Four front doors share one storage pipeline: a REST API (used by the Next.js dashboard), WebDAV (used by Finder), a Telegram admin bot, and an optional local-folder watcher.

```
 Browser dashboard ─┐                              ┌── SQLite (WAL): tree, keys, chunk refs, jobs
 Finder (WebDAV) ───┤                              │
 Telegram bot ──────┼──▶ nas-engine (FastAPI) ─────┼── Disk cache: encrypted chunks (LRU)
 Folder watcher ────┘     UploadService / VFS      │
                                                   └── Telegram Bot API: one document per chunk
```

## Repository layout

| Path | What it holds |
| --- | --- |
| `nas-engine/main.py` | FastAPI app, lifespan (startup checks, background tasks), static dashboard serving, offline CLI (`backup`, `restore`, `audit`, `rechunk`, `forget-backup`) |
| `nas-engine/config.py` | `Settings` (pydantic-settings, reads `.env`); derived limits such as `chunk_size_bytes` |
| `nas-engine/api/` | `auth.py` (Basic + signed tokens), `routes_files.py` (files, uploads, downloads), `routes_system.py` (stats, cache, health) |
| `nas-engine/core/` | Storage logic: `uploads.py`, `vfs.py`, `crypto.py`, `segments.py`, `chunker.py`, `cache.py`, `upload_sessions.py`, `disaster_recovery.py`, `maintenance.py`, `vault_lock.py`, `memory.py`, `startup.py` |
| `nas-engine/database/` | SQLAlchemy models, async session, additive migrations, node ID allocator |
| `nas-engine/telegram_driver/` | `client.py` (Bot API over httpx), `bot.py` (minimal long-polling admin bot) |
| `nas-engine/webdav_server/` | WsgiDAV provider bridged onto the engine's event loop |
| `nas-engine/watcher/` | `LocalSyncDaemon`, a polling one-way sync of a local folder |
| `nas-engine/tests/` | pytest suites; temporary vaults and mock Telegram only |
| `engine/` | The planned Bun replacement for `nas-engine/`, not deployed yet; see `docs/bun-port-plan.md` |
| `parity/` | Black-box tests shared by the Python engine and its planned Bun replacement |
| `frontend/` | Next.js 16 / React 19 dashboard (App Router), Tailwind 4, built with Bun |
| `docs/` | `SAFETY_FIXES.md` (remediation checklist), `range-reads.md` (chunk format research) |
| `.github/workflows/` | Tests on PRs, Docker Hub image build on `main`, Northflank deploy |

## Engine process

One engine process owns one vault. `core/vault_lock.py` takes an exclusive file lock for the server and for every offline CLI command, so maintenance can never run against a live vault. Multiple workers are not supported.

Startup (`engine_lifespan` in `main.py`) runs in this order:

1. **Safety guards.** Refuses to bind a non-loopback host without web auth. Rejects passwords shorter than 12 characters or matching the example values, except that an existing vault whose keys still verify may keep a weak master password (changing it would orphan every file).
2. **`init_db()`.** Creates tables, applies additive `ALTER TABLE` migrations, creates `/` and `/Inbox`, and pins three facts in `system_metadata`:
   - `crypto_parameters`: mode, PBKDF2 iterations and salt. A mismatch on later starts is fatal.
   - `storage_identity`: bot ID and channel ID. A change is fatal once remote chunks exist, so a misconfigured engine can't delete messages in someone else's chat. Legacy vaults bind once with `CONFIRM_LEGACY_STORAGE_IDENTITY=true`.
   - `key_check`: proves `NAS_MASTER_PASSWORD` unlocks this vault.
3. **`reconcile()`.** Aborts every unfinished `UploadJob` left by a crash. Their staged blobs are queued for cleanup. A crashed upload is never published.
4. **WebDAV.** Mounted inside FastAPI at `/webdav`, or as a loopback-only Cheroot server on 8081 with `WEBDAV_STANDALONE_PORT`.
5. **Watcher.** Started when `WATCHER_ENABLED`.
6. **Telegram.** `verify_credentials()` checks the token and channel permissions. The bot starts polling only if this succeeds and `TELEGRAM_ADMIN_USER_ID` is set.
7. **Maintenance loop (every 60 s).** Re-checks Telegram (drives `/api/system/health`), runs remote cleanup, expires idle upload sessions, runs scheduled backups, and returns freed memory to the OS.

Shutdown cancels these tasks in reverse order and closes HTTP clients and the database pool.

`core/memory.py` tunes glibc malloc (mmap threshold, arena count) before heavy imports so 19 MiB buffers go back to the OS. The engine is sized to fit a 512 MB host.

## Bun engine (not deployed yet)

`engine/` replaces `nas-engine/` with one TypeScript process on Bun 1.5, compiled ahead of time to a single executable. It uses the same database, blobs, environment variables and HTTP interface, so either engine can open the vault after the other has stopped. Both take the same file lock. Everything below describes both engines; what differs is listed in `docs/bun-port-plan.md`.

| Files | What they hold |
| --- | --- |
| `main.ts`, `commands.ts`, `app.ts` | Startup order, offline commands, and the wiring of services and HTTP servers |
| `settings.ts`, `lock.ts`, `db.ts` | Settings and startup guards, the vault lock, SQLite with migrations and pinned facts |
| `crypto.ts`, `chunks.ts` | Keys, and both chunk formats |
| `tree.ts`, `changes.ts` | Reading the tree, and changing it |
| `telegram.ts`, `cache.ts`, `reads.ts` | Bot API client, encrypted chunk cache, leased and verified reads |
| `spool.ts`, `uploads.ts`, `sessions.ts`, `form.ts` | Staging, the only upload pipeline, resumable sessions, form uploads |
| `cleanup.ts`, `maintenance.ts` | The only code that deletes blobs, and the loop that runs it |
| `http.ts`, `router.ts`, `auth.ts`, `addresses.ts`, `throttle.ts`, `routes-*.ts`, `static.ts` | HTTP, login, the API and the dashboard files |
| `webdav.ts`, `webdav-write.ts`, `digest.ts`, `locks.ts`, `xml.ts` | WebDAV |
| `bot.ts`, `watcher.ts`, `backup.ts`, `audit.ts` | Admin bot, folder sync, recovery, and vault checks |

Three design rules differ from the Python engine:

- **Uploads stream.** A chunk is sealed and sent 1 MiB at a time. To resend it after a rate limit, the same plaintext is read again and sealed with the same key and nonce; if any tag then differs, the upload is given up, because a nonce must never seal two different texts.
- **Uploads start only from a complete source.** A request that ends early never reaches the pipeline, so it can't replace a file.
- **SQLite is synchronous.** A transaction never waits for anything, so requests can't interleave inside one.

## Data model

All state lives in one SQLite file (default `nas-engine/data/telegram_nas.db`), in WAL mode with `synchronous=FULL` and foreign keys on.

| Table | Purpose |
| --- | --- |
| `file_nodes` | The tree. `path` is unique. Holds `revision`, trash fields (`is_trash`, `original_path`, `trash_origin`), the whole-file SHA-256, and the file's wrapped content key (`encrypted_cek`, `cek_iv`). |
| `file_chunks` | One row per Telegram document: `tg_file_id`, `tg_message_id`, sizes, `iv`, `tag`, chunk SHA-256 and `format_version` (1 or 2). |
| `upload_jobs` | Durable staging record for an in-flight upload: target path, the expected node and revision, the new wrapped key, and a JSON manifest of chunks already sent. |
| `remote_cleanup` | Queue of Telegram blobs to delete physically, with attempts and backoff. |
| `read_leases` | Blobs a reader is using. Cleanup skips them until the lease expires. |
| `backup_references` | Blobs retained by a recovery snapshot. |
| `sync_entries` | The watcher's journal: last synced hash and revision per local path. |
| `system_metadata` | Salt, crypto parameters, storage identity, key check, node ID counter. |

Node IDs come from a monotonic allocator (`database/identity.py`), so an ID is never reused after deletion. Clients pin a file by `(id, revision)`.

## Encryption

Encryption happens in the engine. The engine knows the master password and serves plaintext to authenticated clients. Telegram only ever receives ciphertext (in encrypted modes). This is not end-to-end or zero-knowledge encryption: trust the host.

- **Master key.** PBKDF2-HMAC-SHA256 over `NAS_MASTER_PASSWORD` with a persistent 16-byte salt. `aes_256` (default) uses 100,000 iterations and a 32-byte key. `aes_128` uses 2,000 iterations and a 16-byte key. `none` stores plaintext.
- **File key.** Each upload generates a random content key (CEK). The CEK is wrapped with the master key using AES-GCM and stored on the node. A replacement gets a new CEK.
- **Chunk format 1 (legacy).** The whole chunk is one AES-GCM unit. Nothing can be released until the full chunk is downloaded and its tag verified.
- **Chunk format 2 (current, `core/segments.py`).** A chunk is a run of 1 MiB segments, each sealed separately. The nonce is the chunk's random base nonce XOR the segment index. Associated data binds the segment index and a final-segment flag, so reordered, transplanted or truncated segments fail to open. Overhead is 16 bytes per MiB.

Both formats stay readable; `format_version` decides the read path. See `docs/range-reads.md` for why segmenting won over smaller chunks.

## Chunking and the 20 MB limit

The hosted Bot API lets bots download files of at most 20 MB. `chunk_size_bytes` is clamped to at most 19 MiB of plaintext, so a sealed chunk always stays under the limit. Files are split by `FileChunker`, which also computes the whole-file SHA-256 as it streams.

A self-hosted `telegram-bot-api --local` server lifts the download limit. In that mode `getFile` returns a path on the server's disk, and the engine reads it only from inside `TELEGRAM_LOCAL_FILES_DIR`. Storage chunks stay at 19 MiB either way. Only bot attachments benefit (`BOT_ATTACHMENT_MAX_MB`).

## Write path

Every entry point calls `UploadService.upload()` (`core/uploads.py`). A semaphore caps it at `MAX_CONCURRENT_UPLOADS`.

1. **Stage.** Create an `UploadJob` recording the destination and the existing node's `(id, revision)`, or none. Generate and wrap a new CEK.
2. **Send.** For each chunk: check the job wasn't cancelled, send the document to Telegram, then persist the chunk into the job's manifest before doing anything else. Then write the encrypted chunk to the cache and drop the buffer.
3. **Publish.** In one transaction: move the job from `uploading` to `publishing` (this takes the SQLite writer lock and detects cancellation), check the destination and its parent are unchanged, queue the old version's chunks for cleanup, then swap in the new chunks, key, size and hash. `revision` goes up by one.
4. **Abort.** On any failure or cancellation, the staged chunks are queued for cleanup and the job is deleted. The previous version is untouched.

Publication is atomic. Telegram can't take part in a SQLite transaction, so a crash right after Telegram accepts a document, but before the manifest is saved, can leave an orphan message whose ID the engine never learned. Data is never lost, but that orphan can't be garbage-collected.

### Entry points

- **REST, small files.** `POST /api/files/upload` (multipart). The auth middleware runs before the body is parsed, so unauthorized uploads are rejected before any bytes are spooled.
- **REST, resumable (dashboard files over 8 MiB).** `POST /api/files/uploads` creates a session under `<vault>/upload-sessions/`. `PUT /uploads/{id}?offset=` appends parts (8 MiB advertised, 64 MiB maximum, free-space checked). `GET` reports the resume offset. `POST .../complete` returns `202` and publishes in a background task, because sending every chunk to Telegram can outlast a proxy timeout; the client polls `GET` for the result. Idle sessions expire after `UPLOAD_SESSION_TTL_HOURS`.
- **WebDAV PUT.** `WebDAVUploadBuffer` spools to a temporary file, then uploads on close. OS metadata files (`._*`, `.DS_Store`, `Thumbs.db` and similar) are served virtually and never stored.
- **Bot.** Documents, photos, video and audio from the admin stream to a temporary file and land in `/Inbox`.
- **Watcher.** Rescans `SYNC_FOLDER_PATH` every 5 s and uploads files whose hash changed, passing `expected=(node_id, revision)` from its journal. If the remote file changed meanwhile, the upload is refused as a sync conflict instead of overwriting it. Local deletions are mirrored. Dotfiles and symlinks are skipped.

## Read path

`GET|HEAD /api/files/download/{id}` and `/api/files/stream/{id}` support `Range`, `If-Range` and an optional `?revision=` pin.

1. `open_read()` checks the node is a live file (and at the pinned revision, if given), then records a `ReadLease` over its blobs. A heartbeat renews it every minute. A concurrent overwrite or delete can publish, but cleanup won't delete blobs a reader still holds.
2. The CEK is unwrapped, and the requested byte range is mapped to the chunks it covers.
3. **Format 2:** `iter_range()` serves segments from the cache when present. Otherwise it issues a ranged Telegram download for only the covering segments, verifying and releasing each segment as it arrives. A full-chunk download is written to the cache as it goes. Transient Telegram errors resume from the first unread segment, up to 5 retries.
4. **Format 1:** the whole chunk is fetched (cache first), verified, then sliced. The next format-1 chunk is prefetched while the current one is sent, so at most one extra chunk is held in memory.
5. The first piece is produced before response headers are sent, so storage or integrity errors become proper HTTP errors. Full (non-range) downloads also check the whole-file SHA-256 at the end.

Responses are hardened: `Content-Security-Policy: sandbox`, `nosniff`, `no-store`, and HTML/SVG/XHTML are always sent as attachments so they never run with the API's origin.

WebDAV reads go through `ChunkReader`, a seekable `RawIOBase` that uses the same lease and segment logic and reads in 1 MiB blocks.

## Cache

`core/cache.py` keeps encrypted chunks on disk, under `CACHE_DIR` and keyed by Telegram file ID. Writes go to a temp file and are renamed atomically. An in-memory index shared per directory tracks sizes and last-use times, and evicts least-recently-used entries above `MAX_CACHE_SIZE_GB`. A corrupt entry is dropped and re-fetched. Legacy chunks over the 20 MB limit may exist only in the cache, so they are pinned against eviction and clearing. Losing the cache never loses data, except for those legacy chunks.

## Deletion and cleanup

`core/vfs.py` owns tree changes: name and path validation, cycle and root protection, atomic rename/move (with optional overwrite), recursive copy for WebDAV, and trash. Deleting moves a subtree to trash as one batch (`trash_origin`), so restoring it brings back the same batch. Permanent deletion removes the rows and queues their blobs in `remote_cleanup`.

`UploadService.cleanup()` processes that queue. It drops rows whose blob is still referenced by a file, a backup snapshot or a staged upload. It postpones blobs under a live read lease, and deletes the rest from Telegram. Telegram may refuse to delete messages older than 48 hours. Those retry with exponential backoff (up to a day), while the logical deletion has already taken effect.

## WebDAV bridge

WsgiDAV is synchronous and runs in worker threads. `run_async()` submits coroutines to the engine's event loop, so WebDAV and REST share one database pool, one cache index and one Telegram client. COPY with depth infinity is recursive. ETags are `id-revision-hash`, and ranges and HEAD are supported.

## Telegram driver

`TelegramStorageClient` wraps the Bot API with httpx: `sendDocument`, `getFile`, a streaming range download (`stream_range`), `deleteMessage`, `pinChatMessage` and notifications. It raises typed errors (`TelegramAuthError`, `TelegramPermissionError`, `TelegramRateLimitError`) and honors `retry_after`. `TELEGRAM_MOCK_MODE` swaps in local storage for tests and must never be used in production.

The bot (`bot.py`) is a small long-polling loop with no framework. It answers only `TELEGRAM_ADMIN_USER_ID`, supports `/status`, `/ls`, `/search` and `/help`, and stores incoming attachments in `/Inbox`.

## Authentication

Authentication is off by default for loopback use, and required for any non-loopback bind.

- An HTTP middleware runs `require_auth` on every `/api/*` request before body parsing.
- Writes (non-GET) with an `Origin` header must be same-origin or listed in `CORS_ORIGINS` / `CORS_ORIGIN_REGEX`. This applies even with auth off.
- With auth off, requests must address the engine as `localhost`, an IP address or the host of a configured origin. This stops a web page from reaching the vault by pointing its own domain at your machine (DNS rebinding).
- Accepted credentials are Basic `WEB_USERNAME`/`WEB_PASSWORD`, or a bearer token from `POST /api/auth/session`. Tokens are HMAC-signed, last 8 hours, and are keyed to the credentials plus a per-process nonce, so restarting the engine or changing the password revokes them all.
- A separate `media` token is accepted only as `?access_token=` on GET/HEAD to download and stream URLs, so `<video>` and `<img>` tags can authenticate without exposing the session token. Logs redact it, along with bot tokens.
- After 10 failed passwords in 5 minutes, a client address gets `429` for further password attempts until the oldest failure expires. The dashboard and WebDAV count separately, and existing session tokens keep working. The optional standalone WebDAV port listens on loopback only and isn't limited.
- `GET /api/system/health` is always public and minimal. It returns 503 while Telegram is unreachable.
- WebDAV has its own `WEBDAV_USERNAME` / `WEBDAV_PASSWORD`.

## Recovery backups

`core/disaster_recovery.py` serializes every node and chunk reference into a manifest. The manifest is encrypted with a key derived from the master password (100,000 iterations) and carries an authenticated header with the salt, mode and KDF parameters. It is sent to the storage chat and pinned there. Creating a snapshot also writes `backup_references` for every blob it names, so those blobs survive later deletes until `forget-backup` releases them.

`restore` authenticates and validates the manifest (tree shape, IDs, key metadata) before touching anything. Replacing a populated vault requires `--replace`. The restore runs as one transaction and brings back node IDs, ordering, salt and identity. Manifests over 19 MiB are refused; split manifests aren't implemented yet. Unsigned legacy plaintext manifests need `--allow-legacy-plaintext`.

`maintenance.py` provides `audit` (checks tree and chunk invariants; with `--remote` it downloads and verifies every chunk) and `rechunk NODE_ID` (re-uploads an oversized legacy file as safe chunks, keeping the original if publication fails).

## Frontend

`frontend/` is a Next.js App Router app with four routes: `/` (vault browser), `/inbox`, `/trash` and `/system` (stats, cache, connection). It runs two ways:

- **Dev (`bun run dev`).** Next rewrites `/api/*` to `BACKEND_URL` (default `http://127.0.0.1:8080`).
- **Static export (`bun run build:export`).** Writes `frontend/out/`, which the engine serves at `/`, together with `/_next` assets and the PDF.js worker. A static export has no proxy, so it must be served by the engine or built with a reachable `NEXT_PUBLIC_API_URL`.

Key modules:

- `lib/api.ts`: the single HTTP client. It handles the server URL (default or a user-chosen engine), per-server session tokens (sessionStorage, or localStorage with "stay signed in"), and media URLs with the media token and `?revision=` pin. It throws `AuthRequiredError` and `EngineUnreachableError`, which drive the sign-in panel.
- `hooks/useUploadManager.ts`: a bounded, cancellable upload queue using XHR for progress. Files over 8 MiB use the resumable protocol with retries per part (6 at most) and poll for completion. Each task keeps the server and destination it was queued with, even if the user navigates away.
- `components/preview/`: a full-screen viewer that dispatches by type to image, PDF (virtualized PDF.js pages with lazy canvases and `isEvalSupported: false`), video and audio (shared `useMediaPlayer` controls), Markdown (marked + DOMPurify), JSON and text. Previews are pinned to the revision that was opened.
- Abort controllers and stale-response guards drop results from an old directory, search or server once the user has moved on.

Visual design is described in `DESIGN.md`.

## Testing and CI

- **Backend:** `cd nas-engine && uv run pytest -q`. Tests use temporary SQLite vaults with foreign keys and `TELEGRAM_MOCK_MODE`, and never read the real `.env`. They cover overwrite and cancel races, leases, cleanup, segment tampering, ranges, auth scopes and origins, migrations, WAL, backups and restore.
- **Frontend:** `cd frontend && bun run test && bun run typecheck && bun run lint && bun run build:export`. Tests use Bun with jsdom.
- **Parity:** `cd parity && bun run typecheck && bun run test`. Starts an engine as a separate process on a temporary vault, and can stop it, kill it and audit what is left. The harness refuses settings that could reach a real vault, bot or network. `fake-telegram.ts` stands in for the Bot API and can rate-limit, lose replies, cut or corrupt downloads and refuse deletions. `ENGINE_CMD` selects the engine.
- **Bun engine:** `cd engine && bun run ci`. Type checks, unit tests and, as soon as it serves requests, the parity tests against both the AOT and the regular build.
- **CI:** `test.yml` runs all suites plus `compileall` on every PR and push to `main`. `docker-publish.yml` builds `nas-engine/` and pushes timestamped and `latest` tags to Docker Hub. `docker-publish-bun.yml` does the same for `engine/`: `bun-<time>` is the AOT build and `bun-<time>-jit` the regular one. `deploy-northflank.yml` then deploys the engine named by the repository variable `NORTHFLANK_ENGINE`: `python` (the default), `bun` or `bun-jit`.

Automated tests don't certify live Telegram behavior or real Finder interoperability. `docs/SAFETY_FIXES.md` lists the manual acceptance checks still outstanding.

## Deployment and operations

### Docker

`nas-engine/Dockerfile` installs exactly what `uv.lock` records (no dev packages), runs as the unprivileged user `nas` (UID/GID 10001), binds `0.0.0.0:8080`, and keeps all state in the `/app/data` volume. Its healthcheck calls `/api/system/health`.

```sh
docker build -t telegram-nas nas-engine
docker run -d --name telegram-nas -p 8080:8080 --env-file nas-engine/.env -v telegram-nas-data:/app/data telegram-nas
```

Volumes created by older images were written as root. Fix ownership once with `docker run --rm -v telegram-nas-data:/app/data alpine chown -R 10001:10001 /app/data`, or with `chown` from a one-off root job on platforms such as Northflank. Otherwise the engine can't open its database.

### Remote access

Set `WEB_AUTH_ENABLED=true` with unique credentials, terminate HTTPS at a trusted reverse proxy, and list exact dashboard origins in `CORS_ORIGINS`. The dashboard refuses to sign in to a remote engine over plain HTTP, including LAN `.local` names. The proxy must forward WebDAV methods and the `Destination` header. Never expose an unauthenticated engine through the frontend's dev proxy.

The login limit counts per client address. Behind a proxy, every visitor shares the proxy's address unless you set the environment variable `FORWARDED_ALLOW_IPS` to the proxy's IP or network (for example `10.0.0.0/8`), so a stranger's failed logins could block your own sign-in. Avoid `*`, which lets clients fake their address. Uvicorn reads it from the process environment (including Docker's `--env-file`), not from `nas-engine/.env`.

### Large bot attachments

To accept attachments over 19 MiB through the bot, run `telegram-bot-api --local` with your own `api_id`/`api_hash`, then set `TELEGRAM_API_BASE_URL`, `TELEGRAM_LOCAL_FILES_DIR` (the server's `--dir`, mounted at the same path) and `BOT_ATTACHMENT_MAX_MB`. Log the bot out of the hosted API (`logOut`) once before switching, as Telegram requires.

### Upgrading an existing vault

1. Stop the engine. Copy the database (including any `-wal`/`-shm` files), the salt file, the cache and `.env` to independent storage.
2. Never change the master password, salt, encryption mode or KDF iterations of an existing vault. Startup refuses a mismatch.
3. A legacy vault with remote chunks needs its original bot and channel, plus `CONFIRM_LEGACY_STORAGE_IDENTITY=true` for the first start. Remove the flag afterwards.
4. Run `uv run python main.py audit` (add `--remote` to verify every chunk against Telegram). Use `rechunk NODE_ID` on any file with chunks over the limit.
5. **Don't clear the old cache** until oversized legacy files are rechunked and cache-free downloads have been verified with a separate temporary cache directory.

### Backups

With the engine stopped:

```sh
uv run python main.py backup                       # sends and pins nas_manifest.enc in the storage chat
uv run python main.py restore /path/nas_manifest.enc [--replace]
uv run python main.py forget-backup SNAPSHOT_ID    # releases that snapshot's blobs; it is then no longer recoverable
```

Set `BACKUP_INTERVAL_HOURS` to schedule backups from the running engine. A restore needs the original bot identity, channel, encryption mode and master password. The manifest header supplies the salt, so clear any conflicting `NAS_ENCRYPTION_SALT`. Run only one writable engine per vault: never mutate a restored replica while the original still owns the same Telegram blobs.

## Known limits

- Single engine process per vault; no horizontal scaling.
- Orphan Telegram messages after an ambiguous upload acknowledgement can't be collected.
- Telegram may refuse to delete messages older than 48 hours; these are retried, never guaranteed.
- No split manifests, so very large vaults can't be backed up in one document yet.
- No key rotation or repair tooling for already-corrupt legacy trees.
- The dashboard is online-only (no service worker), and iOS may suspend uploads in the background.
