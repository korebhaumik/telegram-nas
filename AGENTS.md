# Agent guide

For coding agents. Read `ARCHITECTURE.md` before changing the engine and `DESIGN.md` before changing the UI.

## Layout

- `engine/`: the engine, in TypeScript for Bun 1.5. It compiles to one executable. Its files are listed in `ARCHITECTURE.md`.
- `frontend/`: Next.js 16 + React 19 dashboard, built with Bun. It has its own `frontend/AGENTS.md`: this Next.js version differs from your training data, so read `node_modules/next/dist/docs/` before using Next APIs.
- `contract-tests/`: black-box tests that run any engine as a separate process (Bun 1.5). They define the behaviour every version must keep, so they never import engine code. `contract-tests/golden/` holds vaults written by past versions: add to them, but never regenerate one to make a test pass.
- `docs/`: safety checklist, port plan and research notes.

## Commands

```sh
# Engine (`ci` also builds it both ways and runs the contract tests on each)
cd contract-tests && bun install
cd engine && bun install && bun run ci
TELEGRAM_MOCK_MODE=true bun run start     # local run, no real Telegram

# Frontend
cd frontend && bun install
bun run test && bun run typecheck && bun run lint && bun run build:export

# Contract tests alone, on the engine's source (ENGINE_CMD selects another engine)
cd contract-tests && bun install && bun run typecheck && bun run test
```

Run the relevant suite before calling a change done; CI runs them all.

## Rules that protect user data

These are invariants: breaking one can destroy a vault.

1. **Never touch a real vault or `.env`.** Tests use temporary databases and `TELEGRAM_MOCK_MODE` or a fake Telegram server (see `contract-tests/harness.ts`). Don't read, print or commit secrets.
2. **Every write goes through `Uploads.upload()`.** Never write file or chunk rows directly from a route, the bot, WebDAV or the watcher; staging, publish checks and abort cleanup depend on it.
3. **Persist before side effects.** Save each chunk's Telegram identity to the job manifest as soon as Telegram accepts it.
4. **Never delete Telegram blobs inline.** Queue them with `changes.queueCleanup()`. Cleanup checks references, leases and backups first.
5. **Readers hold leases.** New read paths must open files with `using file = reader.open(...)`, which ends the lease.
6. **Migrations are additive.** Add columns with defaults in `engine/db.ts`. Never drop, rename or rewrite existing data.
7. **Pinned parameters stay pinned.** Never change an existing vault's salt, encryption mode, KDF iterations, master key or storage identity.
8. **Respect the 20 MB limit.** A stored chunk must stay at or below 19 MiB of plaintext. Keep reading chunk format 1 when you change format 2.
9. **Verify before release.** Never send plaintext from a chunk or segment whose tag hasn't been checked.
10. **Auth runs first.** Every new `/api/*` route sits behind the login check in `engine/auth.ts`. Only `GET /api/system/health` is public.

## Engine conventions

- SQLite is synchronous. Never `await` inside a transaction.
- Throw `VaultError(message, status)` for user-facing failures, and `StartupError` when the engine must not run.
- Stream, don't buffer whole files: the engine targets 512 MB hosts. Uploads start only from a complete source.
- Keep both builds working: AOT ships, and the regular build is its fallback.
- Every fix gets a regression test: in `contract-tests/tests/` if a client can see it, otherwise in `engine/tests/`.

## Frontend conventions

- All engine HTTP goes through `lib/api.ts`. Media URLs come from `getDownloadUrl` / `getStreamUrl` (token and revision pin).
- Guard async UI against stale results with `AbortController` or a request ID.
- Reuse the classes and tokens in `app/globals.css`; sanitize rendered HTML with DOMPurify.

## Git

- Branch as `type/kebab-description`; never commit to `main`.
- Conventional Commits for commits and PR titles, e.g. `fix(webdav): keep leases on copy`.
- One change per PR, ideally under 400 lines excluding tests, with its docs and tests.
