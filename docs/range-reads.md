# Serving range reads without fetching whole chunks

Research note for Tackle TEL-13. Status: recommendation made; Telegram `Range` support measured on 2026-12-17 (supported, see the end).

## Question

How should the engine serve a small range read or a seek on an uncached file without downloading and decrypting a full 19 MiB chunk?

## How reads work today

- Files are stored as chunks of up to 19 MiB (`CHUNK_SIZE_MB`, capped below the hosted Bot API's 20 MB download limit). Each chunk is one Telegram document message.
- Each chunk is sealed with a single AES-GCM operation, so it has one nonce and one tag (`file_chunks.iv` and `file_chunks.tag`). GCM authenticates the whole sealed unit. Releasing plaintext before the tag is checked would serve unauthenticated bytes, so the engine downloads the full chunk, verifies it, and only then sends anything.
- As a result, a seek into an uncached chunk costs one round-trip to Telegram plus the transfer of the whole chunk, plus a decrypt. At 20 MB/s from Telegram that is about 1 s before the first byte. Each active read holds one 19 MiB plaintext chunk in memory, plus one more while TEL-7's prefetch is running.

## Options

| | Seek / first byte (uncached) | Telegram messages per GB | Memory per active read | Migration |
|---|---|---|---|---|
| **A. Keep as is** (19 MiB GCM chunks) | ~1 s at 20 MB/s (the whole chunk) | ~54 | ~19–38 MiB | none |
| **B. Smaller chunks** (e.g. 4 MiB) | ~0.25 s | ~256 (≈4.75×) | ~4–8 MiB | new uploads only; per-chunk metadata already exists |
| **C. Segmented AEAD inside a chunk** (19 MiB message split into 1 MiB segments, each with its own nonce and tag) | ~50 ms after the first 1 MiB arrives; with Range (supported, measured below) a seek fetches ~1 MiB | ~54 (unchanged) | ~1–2 MiB if streamed | new format version for new uploads; old chunks stay readable |

### A. Keep as is
- Simplest, and already correct.
- Video scrubbing and WebDAV random access stay slow on cold data.
- On a 512 MB host, memory per stream is the main cost.

### B. Smaller chunks
- Seeks get faster, but every file becomes about 4.75× more Telegram messages.
- Bots are rate limited when sending to one chat. Telegram's Bot FAQ cites roughly 20 messages per minute to the same group (not re-verified in this session), so a 1 GB upload could slow from minutes to over ten minutes, with more 429 back-offs.
- More messages also mean more `deleteMessage` work in cleanup, and more messages past Telegram's 48-hour deletion window.
- It doesn't remove "verify before release". It only makes each unit smaller.

### C. Segmented AEAD (recommended)
- Each 19 MiB message holds, say, nineteen 1 MiB segments. Each segment is sealed separately with a nonce derived from the chunk nonce and the segment index. The last segment also authenticates a "final" flag so a truncated chunk can't pass, in the style of a STREAM construction (as used by Tink's streaming AEAD and age).
- Even with no HTTP Range support, the engine can decrypt and release segment 1 as soon as its bytes arrive. Time to first byte falls from a full chunk to about 1 MiB, and plaintext no longer needs to sit in memory as a whole chunk. That is a larger memory win than TEL-7's prefetch cost.
- Telegram's file endpoint honours `Range` (measured below), so a seek can fetch only the segments it needs.
- Message count, rate limits and the 20 MB limit are all unchanged.
- Cost: about 16 extra bytes of tag per segment (~0.0015%), a format version column on `file_chunks`, and a second read path. Existing chunks (format 1, a single GCM unit) are read exactly as today.

## Telegram constraints that matter

- With the hosted Bot API, bots can only download files of at most 20 MB, so a chunk must fit in one message below that ([community summary](https://community.make.com/t/telegram-download-file-size-limit-hit/83893.md), [grammY file guide](https://grammy.dev/guide/files)).
- A self-hosted `telegram-bot-api --local` server removes the download limit and returns an absolute local `file_path` from `getFile` ([tdlight-telegram-bot-api README](https://github.com/tdlight-team/tdlight-telegram-bot-api)). In that mode, local file reads trivially support seeking, so option C would get full random access there (see TEL-12).
- No published source states whether `https://api.telegram.org/file/bot<token>/<path>` answers `Range` requests ([Telegram file docs](https://core.telegram.org/api/files) cover MTProto, not the Bot API file endpoint), so it was measured directly: it does (see below).

## Recommendation

Adopt **option C** for new uploads, with a per-chunk format version. Keep reading format 1 unchanged. Don't shrink chunks (B): it trades a read-latency gain for upload throughput and rate-limit exposure, and C gets most of the latency benefit without that cost.

## Proposed follow-up tickets

1. **Add segmented chunk format v2 (writer, reader, version column)**: new uploads are sealed as 1 MiB segments. Reads verify per segment and stream. Old chunks still verify as single GCM units. The `audit` command understands both formats.
2. **Stream verified segments to clients without holding whole chunks**: REST and WebDAV readers release each verified segment as it arrives, so per-stream memory falls to about 2 MiB.
3. **Fetch only the needed segments for ranged reads**: request just the covering byte range of the stored message (hosted API supports `Range`; local `--local` paths allow seeking).

## Measurement: the hosted file endpoint honours Range

Measured 2026-12-17 against `api.telegram.org`, using a stored 5,237,024-byte chunk of this vault and its real bot token:

| Request | Status | `Content-Range` | Body |
|---|---|---|---|
| no `Range` | 200 | — (`Accept-Ranges: bytes`) | 5,237,024 bytes |
| `bytes=0-1023` | 206 | `bytes 0-1023/5237024` | 1,024 bytes |
| `bytes=1000000-1000999` | 206 | `bytes 1000000-1000999/5237024` | 1,000 bytes |
| `bytes=-500` | 206 | `bytes 5236524-5237023/5237024` | 500 bytes |

Every ranged body matched the corresponding bytes of the full download. So follow-up 3 applies to the hosted API too, and with segmented chunks a cold seek costs one `getFile` plus about one segment of transfer instead of a whole chunk. The `file_path` link is valid for at least an hour, so it can be reused across a file's segment requests.

To repeat the check on another host:

```sh
cd nas-engine
FILE_ID=$(sqlite3 data/telegram_nas.db "SELECT tg_file_id FROM file_chunks LIMIT 1")
TOKEN=$(grep '^TELEGRAM_BOT_TOKEN=' .env | cut -d= -f2- | tr -d '"')
FILE_PATH=$(curl -s "https://api.telegram.org/bot$TOKEN/getFile?file_id=$FILE_ID" | python3 -c 'import sys,json; print(json.load(sys.stdin)["result"]["file_path"])')
curl -s -o /dev/null -D - -H "Range: bytes=0-1023" "https://api.telegram.org/file/bot$TOKEN/$FILE_PATH" | head -8
```
