# Agent guide

For coding agents. Read `ARCHITECTURE.md` before changing the engine and `DESIGN.md` before changing the UI.

## Layout

- `nas-engine/`: Python 3.10+ FastAPI engine. Storage logic lives in `core/`, HTTP routes in `api/`, and models in `database/`.
- `engine/`: its replacement in TypeScript for Bun 1.5, built step by step after `docs/bun-port-plan.md`. It compiles to one executable. Production has run it since January 1, 2027; `nas-engine/` stays as the way back until item 27 of that plan.
- `frontend/`: Next.js 16 + React 19 dashboard, built with Bun. It has its own `frontend/AGENTS.md`: this Next.js version differs from your training data, so read `node_modules/next/dist/docs/` before using Next APIs.
- `parity/`: black-box tests that run any engine as a separate process (Bun 1.5). They define what the Bun port in `docs/bun-port-plan.md` must match, so they never import engine code. `parity/golden/` holds vaults written by past versions: add to them, but never regenerate one to make a test pass.
- `docs/`: safety checklist, port plan and research notes.

## Commands

```sh
# Engine
cd nas-engine && uv sync
uv run pytest -q
TELEGRAM_MOCK_MODE=true uv run python main.py     # local run, no real Telegram

# Bun engine (needs Bun 1.5; `ci` also runs the parity tests that apply so far)
cd engine && bun install && bun run ci

# Frontend
cd frontend && bun install
bun run test && bun run typecheck && bun run lint && bun run build:export

# Parity (needs Bun 1.5 and the engine's dependencies; ENGINE_CMD selects another engine)
cd parity && bun install && bun run typecheck && bun run test
```

Run the relevant suite before calling a change done; CI runs them all.

## Rules that protect user data

These are invariants: breaking one can destroy a vault.

1. **Never touch a real vault or `.env`.** Tests use temporary databases and `TELEGRAM_MOCK_MODE` (see `tests/conftest.py`). Don't read, print or commit secrets.
2. **Every write goes through `UploadService.upload()`.** Never write `FileNode` or `FileChunk` rows directly from a route, the bot, WebDAV or the watcher; staging, publish checks and abort cleanup depend on it.
3. **Persist before side effects.** Save each chunk's Telegram identity to the job manifest as soon as Telegram accepts it.
4. **Never delete Telegram blobs inline.** Queue them with `vfs.queue_cleanup()`. Cleanup checks references, leases and backups first.
5. **Readers hold leases.** New read paths must use `open_read()` / `close_read()`, and close in `finally`.
6. **Migrations are additive.** Add columns with defaults in `init_db()`. Never drop, rename or rewrite existing data.
7. **Pinned parameters stay pinned.** Never change an existing vault's salt, encryption mode, KDF iterations, master key or storage identity.
8. **Respect the 20 MB limit.** A stored chunk must stay at or below 19 MiB of plaintext. Keep reading chunk format 1 when you change format 2.
9. **Verify before release.** Never send plaintext from a chunk or segment whose tag hasn't been checked.
10. **Auth runs first.** Every new `/api/*` route sits behind `require_auth`. Only `GET /api/system/health` is public.

## Engine conventions

- Everything is async; run CPU-heavy crypto and file I/O via `asyncio.to_thread`. WebDAV runs in threads and reaches the loop via `run_async()`.
- Raise `VFSError(message, status)` for user-facing failures.
- Stream, don't buffer whole files: the engine targets 512 MB hosts.
- Every fix gets a regression test, usually in `tests/test_regressions.py` or `tests/test_safety.py`.

## Frontend conventions

- All engine HTTP goes through `lib/api.ts`. Media URLs come from `getDownloadUrl` / `getStreamUrl` (token and revision pin).
- Guard async UI against stale results with `AbortController` or a request ID.
- Reuse the classes and tokens in `app/globals.css`; sanitize rendered HTML with DOMPurify.

## Git

- Branch as `type/kebab-description`; never commit to `main`.
- Conventional Commits for commits and PR titles, e.g. `fix(webdav): keep leases on copy`.
- One change per PR, ideally under 400 lines excluding tests, with its docs and tests.
