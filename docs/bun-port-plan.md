# Plan: port the engine from Python to Bun

Status: **finished on 2027-01-01.** This is a record of the port, which was planned against `3d1fc26`. The Python engine it describes as current is gone from the repository.

**Goal:** replace `nas-engine/` with a Bun 1.5 engine that opens existing vaults unchanged. The gains are lower memory, one language and a single executable. Faster transfers are not a goal.

**Approach:** pin down today's behaviour with tests that run against either engine, then port in order of risk: formats, reads, writes, recovery. Production switched to the Bun AOT build on January 1, 2027 (item 26).

## Architecture decision

**A streaming Bun engine, compiled ahead of time (AOT), with regular Bun as the fallback.**

- **Streaming everywhere.** Uploads seal and send 1 MiB at a time. No code path may hold a whole 19 MiB chunk, except reading old format-1 chunks, which can only be verified whole.
- **One source, two builds.** The same commit produces an AOT image and a regular Bun image, tagged `<version>` and `<version>-jit`. They share every stored format, so falling back means deploying the other tag on the same volume. Nothing is converted.
- **Falling back is a manual choice**, not automatic. An engine that switched itself after a crash could hide a data bug.
- **Both builds must pass every gate.** An untested fallback is not a fallback. AOT is still labelled experimental in Bun's docs, so a failure in AOT alone ships the regular build rather than blocking the port.
- **Code must suit AOT:** no `eval`, no loading code from disk at run time, and settings files read explicitly. CI runs `bun check --aot`.
- **AOT builds only for the machine it runs on**, so the image is built on Linux amd64, as CI already does.

Resending after a rate limit needs care when streaming: reread the same 1 MiB segments and reseal them with the **same key and nonce**, which gives identical bytes. If the source bytes could have changed, start the chunk again with a new nonce. Reusing a nonce with different data would break the encryption.

## Memory test result (2027-01-01)

Peak memory in a 512 MB, 1 CPU Linux container during three simultaneous 95 MiB uploads, then three uncached downloads. Each figure is the median of three fresh runs, taking the worst phase of each run.

| Version | Peak | Against Python today |
| --- | --- | --- |
| Python today | 251 MiB | |
| Bun, same design | 382 MiB | 52% more |
| Bun AOT, same design | 390 MiB | 55% more |
| **Python, streaming uploads** | **133 MiB** | **47% less** |
| Bun, streaming uploads | 88 MiB | 65% less |
| Bun AOT, streaming uploads | 67 MiB | 73% less |

"Streaming" means sealing and sending 1 MiB at a time instead of holding whole 19 MiB chunks.

- **The design matters more than the language.** Porting the current design makes peak memory worse.
- **Streaming in Python gets most of the saving** without touching stored formats or moving any data.
- **The Bun figures are a best case.** That program has only uploads and downloads: no WebDAV, bot, watcher or maintenance. Python ran the whole engine.
- **Limits of the test:** arm64 rather than production's amd64, fake Telegram receiving at about 20 MB/s, resumable uploads only, and no format-1 files.

**Decision:** port anyway, for lower memory than streaming Python plus one language and a single executable. Streaming uploads in the Python engine remains a cheap fallback if the port stops.

The benchmark and the WebDAV spike mentioned below were throwaway code and are not in this repository.

## Rules for the whole port

1. **No schema or format changes** until Python is removed. This is what makes rollback possible.
2. **One engine per vault.** Bun takes the same lock file as Python, so the two can never run together.
3. **Never test on the real vault.** Use fixtures and mock Telegram. The one exception is the read-only check on a copy in stage 3.
4. **A behaviour difference is a bug** unless it is listed under "Accepted differences" below.
5. Every invariant in `AGENTS.md` applies to the Bun engine from its first PR.

## What we already know

Checked on macOS with fake data and Bun 1.5.0:

| Question | Result |
| --- | --- |
| Can Bun read Python's data? | Yes: format 1, format 2, wrapped keys, password check and backup manifest. All 6 tampered segments were rejected. |
| Can Python read Bun's data? | Yes: `audit --remote` reports no issues and the file's hash matches. |
| Can they share the vault lock? | Yes, using `flock` through `bun:ffi`. Each refuses while the other holds it, in regular and AOT builds. |
| Does WebDAV work? | 67 of 67 protocol checks pass. On a real macOS mount, 24 of 26 pass; the other 2 appear to be macOS client limits. Finder was confirmed by hand. The mount tests ran with login off. |
| Does AOT run it? | Yes, the WebDAV spike ran without code changes. |
| Can `Bun.serve` stream downloads? | **Not acceptably.** It drops `Content-Length` on streams. `node:http` keeps it. |
| Can Bun parse large form uploads? | **Not with `formData()`.** A 381 MiB file added 763 MiB of memory. A streaming parser is required. |

**Not checked yet:** WebDAV and the vault lock on Linux, real Telegram, and Finder signing in with a password.

## Compatibility traps

Each of these needs a parity test before the code that touches it is ported.

| Area | What must match |
| --- | --- |
| Pinned metadata | Python compares `crypto_parameters` and `storage_identity` as exact strings with sorted keys and `", "` / `": "` separators. `JSON.stringify` writes them differently, which would stop Python from starting. Write Python's form. |
| Chunk hash | `file_chunks.sha256_hash` covers the plaintext, not the encrypted payload. |
| Password check | Always 100,000 PBKDF2 iterations, whatever the vault's own setting is. |
| Timestamps | Stored as text, `YYYY-MM-DD HH:MM:SS.ffffff` in UTC, and compared as text. |
| Integers | IDs can exceed JavaScript's safe range. Refuse to start rather than round. |
| Names | Python counts code points and JavaScript counts UTF-16 units, so the 1,024-character path limit differs for emoji. The engine does not normalize Unicode; the spike does, and that must not carry over. |
| Settings | Lists are JSON, and `NAS_ENV_FILE` picks the file. AOT builds do not load `.env` themselves. `CORS_ORIGIN_REGEX` uses Python syntax and must match the whole origin. |
| Cancellation | Python relies on `finally` and `asyncio.shield` to release leases and abort jobs. JavaScript promises are not cancelled, so every path needs an explicit abort signal and cleanup. |
| Cut-off uploads | **Do not copy Python here.** Over WebDAV it publishes a partial upload over the old file, then deletes the original from Telegram. Bun must publish only after the whole body has arrived (`request.complete` in `node:http`), and abort otherwise. |
| Transactions | `bun:sqlite` is synchronous. Keep each write in one `BEGIN IMMEDIATE` transaction with **no `await` inside**. Telegram calls happen outside it, and cleanup rechecks references just before each delete. |
| Proxy addresses | Uvicorn implements `FORWARDED_ALLOW_IPS` today. The login limiter depends on it, so Bun must do the same. |
| WebDAV login | WsgiDAV accepts Basic and Digest, and offers Digest by default, so Finder probably uses it today. The spike only handles Basic, so Bun needs Digest added. |

## Stages

Each numbered item is one PR. Each stage has a gate, and work stops if the gate fails.

### Stage 1: parity tests

Worth merging even if the port is dropped: it also covers the Python engine.

The suite lives in `contract-tests/` (called `parity/` during the port), is written with `bun test`, and only talks to an engine as a separate process. `ENGINE_CMD` chooses which engine to start, each run using a temporary vault and a random port. It never imports engine code.

1. **Harness and CI job.** Start and stop an engine, force-kill it, and refuse to run unless the vault is temporary and the settings are fake.
2. **Fake Telegram server.** A small HTTP server used through `TELEGRAM_API_BASE_URL`. It can rate-limit, drop a reply after accepting a file, cut a download short or refuse a delete. Mock mode can't simulate these. A custom URL also switches off the engine's hosted-API rules, so those keep separate tests.
3. **API contract.** Files, trash, search, moves, ranges, `If-Range`, revision pins, error bodies and response headers.
4. **Auth contract.** Origins, host names, token scopes, login limits, proxy addresses, and rejection before the body is read.
5. **WebDAV contract.** Adapt the WebDAV spike's protocol checks and record what Python really does, including Digest and metadata files.
6. **Golden vaults.** Small vaults generated by Python with a fake password: each encryption mode, both chunk formats, an old schema needing migration, and backup manifests. The real past versions wrote them, so they prove that existing vaults still open.
7. **Crash and race tests.** Kill the engine after each upload step; overwrite during a read; cancel during publish. Afterwards, `audit --remote` must be clean and the old file intact. To run cleanup during a read, the tests hold the `getMe` call that comes before it, so Bun must also check Telegram before its first cleanup.

Of the 119 existing Python tests, 68 are in files that already use HTTP at least partly, so start there. The rest test internals; port those with the module they cover.

**Gate:** the suite passes on Python, and deliberately breaking five invariants (for example, skipping the lease check) makes it fail each time.

### Stage 2: foundations

Items 9 to 23 are built, in `engine/`. What remains is saving, renaming and deleting from Finder with the complete engine, and items 26 and 27.

The new engine goes in `engine/`, pinned to Bun 1.5.0. From item 9 on, CI runs each test against both builds.

8. **Measure first.** Done, see the result above. Compare any later build with *streaming* Python, not with Python today.
9. **Settings, vault lock and startup guards.**
10. **Crypto and chunk formats**, tested against the golden vaults in both directions.
11. **Database layer**: connection settings, additive migrations, pinned facts and node IDs.

**Gate:** Bun uses at least 30% less peak memory than Python in item 8. A straight port fails this. A streaming Bun port passes against streaming Python: 50% less with AOT, 34% less without. Repeat the test at the end of stage 4 with the complete engine. AOT must stay below 100 MiB and regular Bun below streaming Python's 133 MiB. Every golden vault must also open in Bun and then reopen in Python.

### Stage 3: read-only engine

This build contains no upload, cleanup, backup or bot code, so it cannot delete anything from Telegram.

12. **HTTP server, auth and read-only API**, on `node:http`.
13. **Read path**: cache, leases, segment streaming, format-1 prefetch and retries.
14. **WebDAV reads**, Basic and Digest login, and static dashboard files. Check a Finder sign-in by hand.

**Gate:** all read, auth and range tests pass. You then run it against a **copy** of your real database with an empty cache, and compare the hashes of a sample of files. This needs your bot token and master password, so you run it yourself.

**Result (2027-01-01):** passed, as reported by the owner. The read-only build opened a copy of the local vault, the sampled downloads matched the hashes that Python stored, and Finder signed in, listed folders and read files. Deleting from Finder was refused, as it must be in this build.

### Stage 4: writes

15. **Tree changes**: create, rename, move, trash, restore and copy.
16. **Upload pipeline**, streaming 1 MiB at a time: stage, send, publish, abort and crash recovery.
17. **Upload routes**: resumable sessions, plus small-file uploads through a streaming form parser.
18. **WebDAV writes and locks.** Must pass the cut-off upload test, which is mandatory for every engine except Python.
19. **Remote cleanup.** Kept separate because it is the only code that permanently deletes stored data.
20. **Admin bot.**
21. **Folder watcher.**

**Result (2027-01-01):** the complete engine, in the same test as above and in the images from item 24:

| Version | Peak | Limit | Health check answers after | Three downloads at once |
| --- | --- | --- | --- | --- |
| Bun AOT | 79 MiB | 100 MiB | 0.4 s | 54 MiB/s |
| Bun, regular | 116 MiB | 133 MiB | 0.5 s | 53 MiB/s |
| Python today | 253 MiB | | 2.1 s | 60 MiB/s |

Peak is the engine process's highest resident memory, as the median of three fresh containers (arm64, 512 MB, 1 CPU). The randomized switching test found no difference between the engines.

**Gate:** the full parity suite passes, including crash tests. A randomized test then alternates Python and Bun on one fake vault, running `audit --remote` after every switch.

### Stage 5: recovery

22. **Backup, restore and forget-backup.**
23. **Audit and rechunk.** Built right after item 16 instead: the tests of every later item end with an audit.

**Gate:** each engine restores the other's backups, and tampered or truncated manifests are refused.

### Stage 6: switch over

24. **Docker images and deploy workflow.** Prepared early: `engine/Dockerfile` and `docker-publish-bun.yml` build both versions under separate tags, and skip the build until `engine/main.ts` exists. What is left is to check both images with the real engine. The automatic deploy keeps shipping Python until the repository variable `NORTHFLANK_ENGINE` says otherwise.
25. **Rehearse the fallback.** On a fake vault, switch AOT to regular Bun to Python and back, with uploads in between and `audit --remote` after each switch. Compare memory, startup and sustained downloads of both builds on Linux amd64.
    - Done on 2027-01-01, on arm64 and on emulated amd64: seven switches on one volume, with every earlier file intact and a clean audit each time.
    - Still open: speed on real amd64 hardware, because emulation says nothing about that.
26. **Switch production**, following the steps below. **Done on January 1, 2027**, with the AOT image `bun-2027-01-01-14-16`:
    - **Checked:** Bun's `audit --remote`, on a temporary copy of the live database, verified all 10 files that have stored data. It reported two trashed files without any chunks, and Python's `audit` reports the same two. Falling back to Python and returning to Bun both worked. The owner then tried the live site and reported that it all works.
    - **Different from the steps:** Northflank's free plan has no volume backups, so the backup is a verified copy of the database in `/app/data/before-bun-2027-01-01`. It does not protect against losing the volume. The audits ran on copies, next to the running engine.
    - **Memory:** 96 MB shortly after starting, against 188 MB for Python.
27. **Remove Python.** Planned for 30 days after the switch. The owner decided on January 1, 2027 to do it right away, so the live engine had little time to prove itself first. Keep schema changes additive for as long as the old Python image may be needed.

**Switching:** set `NORTHFLANK_ENGINE` to `bun`, so that later builds of Python no longer deploy. Check that the Northflank service does not override the start command with `python main.py`. Then stop Python, back up as described in `ARCHITECTURE.md` ("Upgrading an existing vault"), run `audit`, start Bun, run `audit` again, then test one upload, one download and one Finder copy.

**Falling back:** if only AOT misbehaves, deploy the `-jit` tag by hand and set `NORTHFLANK_ENGINE` to `bun-jit`. If both do, set it to `hold`, so that new builds don't deploy, and deploy the last Python image, `2027-01-01-14-17`, by hand on the same volume. Do not restore the old database: that would lose newer uploads. Practise this on a fake vault first.

## When to stop

- The complete engine misses its memory limits at the end of stage 4.
- Any parity failure involving lost data, a wrong deletion or unverified plaintext can't be explained.
- The Python engine needs large feature work at the same time. Two moving targets would undermine the parity tests.

Stopping after stage 1 still leaves a better-tested Python engine. Before stage 6, production has not changed.

## Accepted differences

Python bugs that Bun must not copy. The parity suite requires the right behaviour from every engine except Python:

- A WebDAV upload that is cut off replaces the old file with the partial one.
- Deleting a folder over WebDAV also deletes a locked file inside it.
- Locking a name that does not exist yet answers 500, but still blocks the name.
- Deleting a system file such as `.DS_Store` over WebDAV answers 500.
- A synced folder that is missing, for example on an unmounted disk, counts as empty, so the vault copies go to the trash.

Differences in the Bun engine that no client depends on:

- Validation errors keep the status 422 and name the field at fault, but word the message differently.
- There are no `/docs` and `/openapi.json` pages.
- WebDAV errors are JSON, like those of the API. Digest nonces expire after a while, which clients renew by themselves.
- WebDAV downloads carry the same `nosniff` and sandbox headers as API downloads.
- Changes inside a folder no longer update the modification time of `/` itself.
- Offline commands refuse unknown options instead of ignoring them.
- The admin bot starts even if Telegram was unreachable when the engine did.
- The folder watcher reads a file again only when its size or time has changed.

Likely candidates, to decide when the tests reach them:

- Guessed file types for unusual extensions.

## Decisions needed

| Decision | Suggested default | Needed by |
| --- | --- | --- |
| Can WebDAV ever drop Digest login? | Kept both | Done |
| Write a form parser or add a dependency? | Added `busboy`, a streaming parser without native code | Done |
