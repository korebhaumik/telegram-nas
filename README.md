# 🛡️ Telegram-NAS

> **Zero-Knowledge Encrypted Cloud Storage & WebNAS backed by Telegram.**  
> Turn Telegram into an unlimited, private, end-to-end encrypted personal NAS with a modern Web File Manager and native macOS Finder integration.

---

## ✨ Features

- 🔒 **Zero-Knowledge Cryptography**: Client-side `AES-256-GCM` encryption with PBKDF2-HMAC-SHA256 key derivation. Telegram only ever receives opaque, high-entropy encrypted binary blobs with randomized identifiers.
- 🚀 **Bypasses 50MB Bot Limit**: Automatic streaming chunker splits multi-gigabyte files into 30MB encrypted parts and transparently reassembles them on the fly.
- 🌐 **Modern WebNAS Dashboard**: Fast, responsive web file manager featuring drag-and-drop uploads, breadcrumbs, search, trash bin, and instant preview.
- 🎬 **HTTP 206 Partial Content Streaming**: Stream MP4/MKV/WebM videos and audio directly in your browser with instant byte-range seeking without downloading the whole file first.
- 🍎 **Native macOS Finder WebDAV Drive**: Mount your Telegram NAS just like a physical Synology or QNAP drive via macOS Finder (`Cmd + K` → `http://127.0.0.1:8081`). No third-party kernel extensions or macFUSE required.
- 🔄 **Local Synced Folder (Hybrid Mode)**: Automatically watches a designated local folder on your Mac (e.g. `~/TelegramNAS_Sync`) and syncs new and modified files directly to Telegram.
- 🤖 **Interactive Telegram Bot**: Send any photo, video, or document to your bot directly on your phone or desktop, and it will be encrypted and deposited straight into your `/Inbox`.
- 💾 **Disaster Recovery**: Periodic encrypted snapshots of your filesystem index can be pinned to your storage channel. Rebuild your entire NAS on a brand new machine with just your bot token and master password!

---

## 📁 Project Architecture

The repository is organized into two primary top-level folders:
- **`nas-engine/`**: The complete Python WebNAS backend, cryptography engine, virtual filesystem, background sync watcher, WebDAV provider, and Telegram driver.
- **`frontend/`**: The dedicated WebNAS web dashboard built with Next.js 16, React 19, TypeScript, and Tailwind CSS v4.

---

## 🚀 Quick Start Guide

### 1. Prerequisites
- macOS (Apple Silicon or Intel) or Linux
- Python 3.10+ (Python 3.13 / 3.14 supported)
- [uv](https://docs.astral.sh/uv/) (recommended) or pip
- [Bun](https://bun.sh/) (for frontend)

### 2. Setup NAS Engine Backend
```bash
cd nas-engine

# Sync and install all dependencies:
uv sync

# Configure credentials:
cp .env.example .env
```

Alternatively, with standard pip:
```bash
cd nas-engine
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

### 3. Configure Credentials
Edit `nas-engine/.env` with your settings:
```bash
# 1. Telegram Bot Token from @BotFather
TELEGRAM_BOT_TOKEN="1234567890:ABCdefGHIjklMNOpqrSTUvwxyz"

# 2. Your Private Storage Channel ID (e.g. -1001234567890)
TELEGRAM_CHANNEL_ID="-1001234567890"

# 3. Your Telegram User ID (obtained from @userinfobot)
TELEGRAM_ADMIN_USER_ID="123456789"

# 4. Master Encryption Password (KEEP THIS SAFE!)
NAS_MASTER_PASSWORD="choose_a_strong_passphrase"
```

> **💡 How to get Channel ID:**  
> 1. Create a private Channel or Supergroup in Telegram.  
> 2. Add your bot as an **Administrator** with permission to post messages.  
> 3. Forward a message from that channel to `@userinfobot` or `@JsonDumpBot` to get the channel's ID (e.g. `-100...`).

---

## 💻 Running Telegram-NAS

### 1. Start WebNAS Backend (API + WebDAV + Telegram Bot)
```bash
cd nas-engine
uv run python main.py
```

### 2. Start Dedicated WebNAS Dashboard (Next.js + TypeScript + Tailwind v4 with Bun)
```bash
cd frontend
bun run dev
```

Once running, access:
- 🌐 **Dedicated WebNAS App**: [http://localhost:3000](http://localhost:3000)
- 📡 **WebDAV Finder Mount**: `http://127.0.0.1:8081`
- 📖 **Interactive API Docs**: [http://localhost:8080/docs](http://localhost:8080/docs)
- 🚀 *(Optional)* If you build the static export (`cd frontend && bun run build:export`), FastAPI serves the new Next.js dashboard directly on [http://localhost:8080](http://localhost:8080) as a single unified process!


---

## 🍏 Mounting as a Native Drive in macOS Finder

1. Open **Finder** on your Mac.
2. In the top menu bar, click **Go** → **Connect to Server...** (or press `Cmd + K`).
3. Enter the server address:
   ```
   http://127.0.0.1:8081
   ```
4. Click **Connect**.
5. When prompted for credentials, select **Registered User** and enter:
   - **Name**: `nasuser` (or the value set in `.env`)
   - **Password**: `naspassword` (or the value set in `.env`)
6. Your Telegram-NAS will mount on your Desktop and in the Finder sidebar just like an external USB or physical NAS drive! You can drag and drop files directly into it.

---

## 🔄 Local Folder Watcher (Hybrid Mode)

To have a folder on your Mac automatically sync to Telegram-NAS:
1. In `.env`, set:
   ```bash
   WATCHER_ENABLED=true
   SYNC_FOLDER_PATH="~/TelegramNAS_Sync"
   ```
2. Any files you drop into `~/TelegramNAS_Sync` will be automatically encrypted and uploaded in the background!

---

## 🤖 Using the Telegram Bot Interface

You can interact with your storage directly from the Telegram mobile or desktop app:
- **Send any file/document/media**: The bot encrypts it and drops it into `/Inbox`.
- `/status` - View total files, stored data size, and encrypted chunk count.
- `/ls [path]` - List files in `/` or subdirectories.
- `/search <query>` - Find files across your NAS.
- `/help` - Show commands.

---

## 🛟 Disaster Recovery (Restore on Any Machine)

### Create a Manifest Backup
```bash
cd nas-engine
uv run python main.py backup
```
This exports and encrypts your filesystem database into `nas_manifest.enc` and posts it to your Telegram channel.

### Restore on a New Machine
If your Mac disk is lost, install Telegram-NAS on a fresh computer, set `nas-engine/.env` with the same master password, and run:
```bash
cd nas-engine
uv run python main.py restore path/to/nas_manifest.enc
```
All folders, file metadata, and chunk mappings will be completely restored from scratch!

---

## 🧪 Running Automated Tests

Run the full automated test suite (15 unit & integration tests):
```bash
cd nas-engine
uv run pytest
```
Or from the project root:
```bash
uv run --directory nas-engine pytest
```
Tests verify:
- AES-256-GCM authenticated encryption & tamper rejection
- Streaming chunker & reassembly
- Virtual File System hierarchy and soft-delete/restore
- REST API upload, download, and HTTP 206 range streaming
