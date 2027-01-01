# Remediation status and release checklist

> This checklist records work on the former Python engine, so its file names are from before the move to Bun. The behaviour it describes is now checked by `contract-tests/`.

This implementation addresses the main audit categories. It is a substantial safety refactor, not a claim that every possible defect is gone.

## Implemented

| Area | Principal implementation |
| --- | --- |
| Failed/concurrent overwrite safety, cancellation, startup reconciliation, bounded ingestion | `nas-engine/core/uploads.py` and ingestion adapters |
| Reader snapshots during replacement/deletion | renewable read leases in `core/uploads.py`, REST and WebDAV readers |
| Copies, backups, and physical cleanup | reference-aware cleanup queue; protected backup references; retry backoff |
| Root, parents, cycles, wildcard paths, collisions, atomic moves, trash batches | `nas-engine/core/vfs.py` |
| Legacy migration and ID reuse | additive migrations, retained legacy chunk-count column, monotonic ID allocator |
| Recovery | authenticated headers; validation before replacement; transactional node/key/salt/identity restoration; preserved snapshot references |
| Hosted download limit | capped 19 MiB chunks, protected oversized legacy cache entries, offline `audit` / `rechunk` |
| Security | auth before multipart body parsing; trusted write origins; scoped/engine-bound signed sessions; strict bot authorization; credential/startup guards; secret-redacted logs |
| Protocol/sync/cache | single async WebDAV loop, spooled writers, range/HEAD handling, watcher journals and content hashes, atomic cache replacement |
| Frontend | server-scoped credentials, bounded/cancellable upload queue, captured destinations, abort/stale-response guards, sanitized Markdown, revision-pinned previews, disabled PDF evaluation, resource cleanup |
| Deployment and documentation | loopback defaults, explicit mock mode, public minimal readiness, protected stats, static asset serving, corrected engine-side encryption/privacy claims |

The database and salt must remain paired with the original master password, encryption mode, KDF parameters, and Telegram identity. Existing corrupt trees are reported, not automatically rewritten. Legacy plaintext recovery requires explicit unsafe opt-in; new backups always authenticate.

## Automated checks

Latest local validation: **72 backend tests**, **9 frontend tests**, TypeScript, ESLint, static export, Python compilation, and the real-HTTP mock smoke test passed. CI has been added but has not yet run on GitHub.

- Backend regression suites use temporary SQLite databases with foreign keys and mock Telegram. They do not read the real `.env`.
- Coverage includes failed/cancelled overwrites, optimistic publication, parent replacement, trash/tree invariants, cache corruption, reader leases, backup retention, fresh-salt restore, legacy migrations, ranges/HEAD, auth scopes/origins, pre-body rejection, ID reuse, and log redaction.
- Frontend tests cover URL validation, token scoping, cross-server stale preview requests, revision pinning, cross-tab changes, Finder URLs, bounded queue behavior, and Markdown sanitization.
- TypeScript, ESLint, static export, and Python compilation are checked separately.
- A real HTTP/uvloop smoke test with **mock Telegram only** exercised startup/auth, upload/download, WebDAV PUT/COPY/GET/PROPFIND, PDF-worker serving, graceful shutdown, and secret-redacted logs.

## Still required before production release

1. Preserve an independent raw vault/cache backup and verify legacy storage identity before the first upgraded startup.
2. Rechunk recoverable oversized files. Verify complete cache-free remote downloads using a separate temporary cache; do not clear the only old copy.
3. Exercise real Telegram: rate limits, failed/delayed acknowledgements, channel permissions, revoked tokens, deletion refusal/48-hour policy, and restored files.
4. Exercise actual macOS Finder: recursive COPY/MOVE, overwrites, Unicode names, ranges, interrupted PUT, metadata/resource-fork traffic, timestamps, and authentication/reconnect behavior.
5. Run large-file/RSS/disk-capacity tests. Multipart and WebDAV bodies, bot ingestion, and watcher snapshots use temporary disk; reserve approximately the input-file size, plus cache headroom.
6. Run browser interaction tests for directory/search races, server changes during uploads/previews, trash conflicts, audio seeking, and PDF teardown. Unit tests do not replace browser/Finder acceptance.
7. Implement split-manifest backups for indexes beyond the hosted safe download limit. Oversized manifests currently fail explicitly and release pre-delivery reservations rather than creating unreadable backups.
8. Plan explicit repair/crypto-rotation tooling for already-corrupt legacy trees or changing pinned vault parameters. The current behavior intentionally refuses unsafe guesses or silent re-keying.

Only one writable engine may own a vault's remote references. Verify restored replicas offline/read-only before handing over ownership. Telegram cannot atomically commit with SQLite; an uncertain delivery or crash after upload acknowledgement can leave an unknown orphan message. The prior published file remains intact, but unknown IDs cannot be garbage-collected reliably.
