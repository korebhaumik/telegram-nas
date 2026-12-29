# Telegram-NAS

A personal NAS that keeps your files as encrypted chunks in a Telegram chat. Browse them from a web dashboard, mount them in Finder, or drop them into a Telegram bot.

## Showcase

- **Encrypted at rest on Telegram.** Each file gets its own AES-GCM key. Chunks are sealed in 1 MiB segments, so streams and seeks fetch only what they need.
- **Web dashboard.** Grid and list views, search, a trash you can restore from, drag-and-drop uploads that resume after a dropped connection, and full-screen previews for images, PDFs, video, audio, Markdown, JSON and text.
- **Finder / WebDAV.** Mount the vault as a network drive with `Cmd+K`.
- **Telegram bot.** Send a file to your bot and it lands in `/Inbox`. Use `/ls`, `/search` and `/status` from your phone.
- **Folder sync.** Optionally mirror a local folder into the vault.
- **Safe by design.** Uploads publish atomically, so a failed replace never damages the old version. Downloads are verified, deletion is reference-aware, and you can run authenticated recovery backups and offline audits.
- **Installable on iPhone.** Add the dashboard to your Home Screen as a web app.

> **Trust model:** encryption runs in the engine, not in your browser. The engine holds the master password and serves decrypted files, so run it on a host you trust and use HTTPS remotely. This is not end-to-end encryption, and Telegram's quotas and retention policies still apply.

## Setup

Requires macOS or Linux, Python 3.10+ with [uv](https://docs.astral.sh/uv/), and [Bun](https://bun.sh).

**1. Configure the engine**

```sh
cd nas-engine
uv sync
cp .env.example .env && chmod 600 .env
```

Fill in `.env`:

- `TELEGRAM_BOT_TOKEN` from [@BotFather](https://t.me/BotFather).
- `TELEGRAM_CHANNEL_ID`: the numeric ID of a private channel or group where the bot can post documents, or of your own chat with the bot (press **Start** first). Bots can't write to Saved Messages.
- `TELEGRAM_ADMIN_USER_ID`: your numeric Telegram user ID. Without it, the bot ignores everyone.
- Unique passwords of at least 12 characters for `NAS_MASTER_PASSWORD`, `WEB_PASSWORD` and `WEBDAV_PASSWORD`.
- Leave `NAS_ENCRYPTION_SALT` empty for a new vault.

**2. Run the engine**

```sh
uv run python main.py
```

The API listens on `http://127.0.0.1:8080`.

**3. Run the dashboard**

```sh
cd frontend
bun install
bun run dev
```

Open `http://localhost:3000`. To have the engine serve the dashboard itself, run `bun run build:export` instead and open `http://127.0.0.1:8080`.

**4. Mount in Finder**

Open Finder → **Connect to Server** (`Cmd+K`) → `http://127.0.0.1:8080/webdav`, and sign in with `WEBDAV_USERNAME` / `WEBDAV_PASSWORD`.

### Docker

```sh
docker build -t telegram-nas nas-engine
docker run -d --name telegram-nas -p 8080:8080 --env-file nas-engine/.env -v telegram-nas-data:/app/data telegram-nas
```

## Tests

```sh
cd nas-engine && uv run pytest -q
cd frontend && bun run test && bun run typecheck && bun run lint
```

## Learn more

- [ARCHITECTURE.md](ARCHITECTURE.md): how storage, encryption, uploads and reads work, plus remote access, upgrades and backup/restore.
- [DESIGN.md](DESIGN.md): the dashboard's visual language.
- [AGENTS.md](AGENTS.md): rules for coding agents working in this repo.
- [docs/SAFETY_FIXES.md](docs/SAFETY_FIXES.md): the safety checklist and remaining acceptance checks.

> **Upgrading an existing vault?** Back it up and read [Upgrading an existing vault](ARCHITECTURE.md#upgrading-an-existing-vault) first. Never change the master password, salt or encryption mode of a vault that already holds files.

## License

[MIT](LICENSE)
