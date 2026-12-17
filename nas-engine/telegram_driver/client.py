import asyncio
import logging
from pathlib import Path
from uuid import uuid4
from typing import Optional, Tuple
import httpx
from config import settings

MAX_LOCAL_CHUNK_BYTES = 64 * 1024 * 1024  # Far above any stored chunk; bounds a misreported path.

logger = logging.getLogger(__name__)


class TelegramAPIError(RuntimeError):
    """Base exception for Telegram API errors."""
    def __init__(self, endpoint: str, error_code: Optional[int], description: str):
        self.endpoint = endpoint
        self.error_code = error_code
        self.description = description
        super().__init__(f"Telegram API error ({endpoint}) [HTTP {error_code or 'Unknown'}]: {description}")


class TelegramAuthError(TelegramAPIError):
    """Raised when Telegram Bot Token is invalid or unauthorized (HTTP 401)."""
    pass


class TelegramPermissionError(TelegramAPIError):
    """Raised when bot lacks permissions to chat/channel or chat not found (HTTP 400/403)."""
    pass


class TelegramRateLimitError(TelegramAPIError):
    """Raised when Telegram flood wait retries are exceeded (HTTP 429)."""
    pass


class _BufferReader:
    """Seekable file view over a bytes-like buffer, so a sealed chunk is uploaded without a copy."""
    def __init__(self, buffer):
        self.view, self.position = memoryview(buffer), 0

    def read(self, size=-1):
        end = len(self.view) if size is None or size < 0 else min(len(self.view), self.position + size)
        data = bytes(self.view[self.position:end])
        self.position = end
        return data

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        self.position = offset if whence == 0 else self.position + offset if whence == 1 else len(self.view) + offset
        return self.position


class TelegramStorageClient:
    """
    Async client for Telegram Bot API handling chunk uploads, downloads,
    and automatic retry on flood control (HTTP 429).
    """

    def __init__(
        self,
        token: Optional[str] = None,
        channel_id: Optional[str] = None,
        base_url: Optional[str] = None,
        mock_mode: bool = False,
    ):
        self.token = token or settings.TELEGRAM_BOT_TOKEN
        self.channel_id = channel_id or settings.TELEGRAM_CHANNEL_ID
        self.base_url = (base_url or settings.TELEGRAM_API_BASE_URL).rstrip("/")
        self.mock_mode = mock_mode or settings.TELEGRAM_MOCK_MODE
        if not self.mock_mode and (not self.token or self.token == "placeholder_token" or "your_telegram" in self.token):
            logger.warning("Telegram is not configured; mock storage is NOT enabled implicitly")

        self._client: Optional[httpx.AsyncClient] = None
        self._loop = None
        self._mock_storage_dir = settings.resolved_cache_dir / "mock_telegram"
        if self.mock_mode:
            self._mock_storage_dir.mkdir(parents=True, exist_ok=True)
            logger.info("TelegramStorageClient running in local MOCK mode (storing in %s)", self._mock_storage_dir)

    async def get_client(self) -> httpx.AsyncClient:
        current_loop = asyncio.get_running_loop()
        if (
            self._client is None
            or self._client.is_closed
            or self._loop != current_loop
        ):
            if self._client and not self._client.is_closed:
                if self._loop != current_loop:
                    raise RuntimeError("Telegram client used from multiple event loops")
                await self._client.aclose()
            self._loop = current_loop
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=30.0))
        return self._client

    async def close(self):
        if self._client and not self._client.is_closed:
            await self._client.aclose()

    async def verify_credentials(self) -> dict:
        """
        Validates bot identity and storage chat access.
        Private bot/user chats do not have administrator permissions.
        Returns bot info dict or raises TelegramAPIError.
        """
        if self.mock_mode:
            logger.info("Telegram client in mock mode - skipping live credential verification.")
            return {"id": 0, "is_bot": True, "username": "mock_bot", "first_name": "Mock Bot"}

        try:
            res = await self._execute_request("GET", "getMe")
            bot_user = res.get("result", {})
            chat_response = await self._execute_request("POST", "getChat", json={"chat_id": self.channel_id})
            chat = chat_response.get("result", {})
            chat_type = chat.get("type")
            if chat_type == "private":
                # getChatMember's administrator rules do not apply to DMs.
                # The user must start/unblock the bot; sendDocument still reports
                # delivery errors if the bot subsequently loses access.
                logger.info("Storage destination is a private bot/user chat")
            elif chat_type in ("channel", "group", "supergroup"):
                membership = await self._execute_request("POST", "getChatMember", json={"chat_id": self.channel_id, "user_id": bot_user["id"]})
                member = membership.get("result", {})
                status = member.get("status")
                if chat_type == "channel":
                    if status not in ("administrator", "creator") or member.get("can_post_messages") is False:
                        raise TelegramPermissionError("getChatMember", 403, "Storage channel requires a bot administrator with posting permission")
                elif status in ("administrator", "creator"):
                    pass
                elif status == "member":
                    permissions = chat.get("permissions", {})
                    if permissions.get("can_send_documents", permissions.get("can_send_media_messages")) is False:
                        raise TelegramPermissionError("getChat", 403, "Storage group does not permit the bot to send documents")
                elif status == "restricted" and member.get("is_member") and member.get("can_send_documents"):
                    pass
                else:
                    raise TelegramPermissionError("getChatMember", 403, "Bot is not an active group member permitted to send documents")
            else:
                raise TelegramPermissionError("getChat", 403, "Unsupported or missing storage chat type")
            logger.info(
                "✅ Telegram Bot authenticated successfully as @%s (ID: %s, Name: '%s')",
                bot_user.get("username"),
                bot_user.get("id"),
                bot_user.get("first_name"),
            )
            return bot_user
        except TelegramAuthError:
            raise
        except Exception as e:
            logger.error("Failed to verify Telegram credentials: %s", e)
            raise

    async def _execute_request(self, method: str, endpoint: str, **kwargs) -> dict:
        url = f"{self.base_url}/bot{self.token}/{endpoint}"
        client = await self.get_client()

        max_retries = 5
        for attempt in range(max_retries):
            try:
                response = await client.request(method, url, **kwargs)
                try:
                    data = response.json()
                except Exception:
                    data = {}

                status_code = response.status_code
                error_code = data.get("error_code", status_code)
                error_desc = data.get("description", response.text or "Unknown Telegram error")

                if status_code == 429:
                    retry_after = data.get("parameters", {}).get("retry_after", 2)
                    logger.warning("Telegram flood limit hit (429) on %s. Retrying in %ss (attempt %d/%d)...", endpoint, retry_after, attempt + 1, max_retries)
                    await asyncio.sleep(retry_after)
                    continue

                if status_code >= 500 and endpoint != "sendDocument" and attempt < max_retries - 1:
                    await asyncio.sleep(2 ** attempt)
                    continue
                if not data.get("ok"):
                    desc_lower = error_desc.lower()
                    if status_code == 401 or error_code == 401 or "unauthorized" in desc_lower:
                        logger.critical(
                            "🛑 Telegram Authentication Failed (HTTP 401 Unauthorized) on endpoint '%s'. "
                            "TELEGRAM_BOT_TOKEN in .env is invalid or revoked. Please verify or regenerate it with @BotFather.",
                            endpoint,
                        )
                        raise TelegramAuthError(endpoint, error_code, error_desc)

                    if status_code in (400, 403) or any(phrase in desc_lower for phrase in ("chat not found", "bot is not a member", "not enough rights", "bot was blocked", "cannot send messages")):
                        logger.error(
                            "⛔ Telegram Channel/Chat Access Error on '%s': %s. "
                            "Ensure TELEGRAM_CHANNEL_ID ('%s') is correct and the bot has been added as an Administrator.",
                            endpoint,
                            error_desc,
                            self.channel_id,
                        )
                        raise TelegramPermissionError(endpoint, error_code, error_desc)

                    logger.error("Telegram API returned failure on '%s' [code %s]: %s", endpoint, error_code, error_desc)
                    raise TelegramAPIError(endpoint, error_code, error_desc)

                return data

            except (TelegramAPIError, RuntimeError):
                raise
            except httpx.RequestError as e:
                if endpoint == "sendDocument" and not isinstance(e, (httpx.ConnectError, httpx.ConnectTimeout)):
                    raise TelegramAPIError(endpoint, None, "Upload delivery uncertain after a network interruption; original file was not replaced") from e
                if attempt == max_retries - 1:
                    logger.error("Failed to communicate with Telegram API after %d attempts: %s", max_retries, e)
                    raise TelegramAPIError(endpoint, None, f"Network error: {e}")
                await asyncio.sleep(2 ** attempt)

        raise TelegramRateLimitError(endpoint, 429, "Max retries exceeded due to Telegram rate limiting")

    async def upload_chunk(
        self,
        chunk_data: bytes,
        chunk_name: str,
        caption: Optional[str] = None,
    ) -> Tuple[str, int]:
        """
        Uploads an encrypted chunk as a document to the configured Telegram chat.
        Returns (tg_file_id, tg_message_id).
        """
        if self.mock_mode:
            mock_id = f"mock_{uuid4().hex}"
            dest = self._mock_storage_dir / f"{mock_id}.bin"
            dest.write_bytes(chunk_data)
            return mock_id, 1001

        if not isinstance(chunk_data, bytes):
            chunk_data = _BufferReader(chunk_data)  # httpx multipart takes bytes or files, not bytearrays.
        files = {
            "document": (chunk_name, chunk_data, "application/octet-stream")
        }
        data = {
            "chat_id": self.channel_id,
            "caption": caption or f"TG-NAS Chunk: {chunk_name}",
        }

        resp = await self._execute_request("POST", "sendDocument", data=data, files=files)
        result = resp["result"]
        file_id = result["document"]["file_id"]
        message_id = result["message_id"]
        return file_id, message_id

    async def download_chunk(self, file_id: str) -> bytes:
        """
        Downloads a chunk from Telegram by file_id (a bytes-like object).
        """
        if self.mock_mode:
            dest = self._mock_storage_dir / f"{file_id}.bin"
            if not dest.exists():
                raise FileNotFoundError(f"Mock chunk {file_id} not found on disk")
            return dest.read_bytes()

        # Step 1: Call getFile
        file_info = await self._execute_request("POST", "getFile", json={"file_id": file_id})
        file_path = file_info["result"]["file_path"]
        if file_path.startswith("/"):
            # Self-hosted `telegram-bot-api --local`: read the stored file from its data directory.
            body = bytearray()
            sink = type("Sink", (), {"write": staticmethod(body.extend)})
            await asyncio.to_thread(self._copy_local_file, file_path, sink, MAX_LOCAL_CHUNK_BYTES)
            return body

        # Step 2: Download raw binary
        download_url = f"{self.base_url}/file/bot{self.token}/{file_path}"
        client = await self.get_client()
        for attempt in range(5):
            try:
                # One growing buffer; resp.content would briefly hold the body twice.
                body = bytearray()
                async with client.stream("GET", download_url) as resp:
                    resp.raise_for_status()
                    async for piece in resp.aiter_raw():
                        body += piece
                return body
            except (httpx.RequestError, httpx.HTTPStatusError) as exc:
                if attempt == 4:
                    raise TelegramAPIError("download", None, "Chunk download failed") from exc
                await asyncio.sleep(2 ** attempt)

    async def stream_range(self, file_id: str, start: int, end: int, piece_bytes: int = 256 * 1024):
        """Yields bytes start..end (inclusive) of a stored blob, asking Telegram for only that range.

        A server that ignores Range and answers 200 still works: the skipped prefix is
        discarded as it arrives instead of being buffered.
        """
        if self.mock_mode:
            path = self._mock_storage_dir / f"{file_id}.bin"
            if not path.exists():
                raise FileNotFoundError(f"Mock chunk {file_id} not found on disk")
            async for piece in self._read_file_range(path, start, end, piece_bytes):
                yield piece
            return

        file_info = await self._execute_request("POST", "getFile", json={"file_id": file_id})
        file_path = file_info["result"]["file_path"]
        if file_path.startswith("/"):
            # Self-hosted `telegram-bot-api --local`: seek within its data directory.
            try:
                async for piece in self._read_file_range(self._local_path(file_path), start, end, piece_bytes):
                    yield piece
            except OSError as exc:
                raise TelegramAPIError("download", None, "Local Bot API file could not be read") from exc
            return
        url = f"{self.base_url}/file/bot{self.token}/{file_path}"
        client = await self.get_client()
        try:
            async with client.stream("GET", url, headers={"Range": f"bytes={start}-{end}"}) as resp:
                resp.raise_for_status()
                skip = start if resp.status_code == 200 else 0
                remaining = end - start + 1
                async for piece in resp.aiter_raw(piece_bytes):
                    if skip:
                        dropped = min(skip, len(piece))
                        piece, skip = piece[dropped:], skip - dropped
                    if not piece:
                        continue
                    piece = piece[:remaining]
                    remaining -= len(piece)
                    yield piece
                    if remaining <= 0:
                        return
        except (httpx.RequestError, httpx.HTTPStatusError) as exc:
            # Never surface the URL: it contains the bot token.
            raise TelegramAPIError("download", None, "Chunk range download failed") from exc

    async def call(self, endpoint: str, **params) -> dict:
        """Calls a Bot API method with JSON parameters and returns its result."""
        return (await self._execute_request("POST", endpoint, json=params))["result"]

    async def download_file_to(self, file_id: str, destination, max_bytes: int) -> int:
        """Streams a Telegram file into a writable binary object without buffering it in memory."""
        info = await self.call("getFile", file_id=file_id)
        if info.get("file_size") and info["file_size"] > max_bytes:
            raise ValueError("Attachment exceeds the download size limit")
        if info["file_path"].startswith("/"):
            # A self-hosted `telegram-bot-api --local` server returns a path on its disk.
            return await asyncio.to_thread(self._copy_local_file, info["file_path"], destination, max_bytes)
        url = f"{self.base_url}/file/bot{self.token}/{info['file_path']}"
        client = await self.get_client()
        written = 0
        try:
            async with client.stream("GET", url) as resp:
                resp.raise_for_status()
                async for piece in resp.aiter_raw():
                    written += len(piece)
                    if written > max_bytes:
                        raise ValueError("Attachment exceeds the download size limit")
                    destination.write(piece)
        except (httpx.RequestError, httpx.HTTPStatusError) as exc:
            # Never surface the URL: it contains the bot token.
            raise TelegramAPIError("download", None, "Attachment download failed") from exc
        return written

    @staticmethod
    def _local_path(file_path):
        root = settings.TELEGRAM_LOCAL_FILES_DIR
        if not root:
            raise TelegramAPIError("download", None, "Bot API returned a local file path; set TELEGRAM_LOCAL_FILES_DIR")
        root_path = Path(root).expanduser().resolve()
        source = Path(file_path).resolve()
        if not source.is_relative_to(root_path):
            raise TelegramAPIError("download", None, "Bot API file path is outside TELEGRAM_LOCAL_FILES_DIR")
        return source

    @staticmethod
    async def _read_file_range(path, start, end, piece_bytes):
        with open(path, "rb") as source:
            source.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                piece = await asyncio.to_thread(source.read, min(piece_bytes, remaining))
                if not piece:
                    return
                remaining -= len(piece)
                yield piece

    @classmethod
    def _copy_local_file(cls, file_path, destination, max_bytes):
        source = cls._local_path(file_path)
        written = 0
        try:
            with open(source, "rb") as handle:
                while piece := handle.read(1024 * 1024):
                    written += len(piece)
                    if written > max_bytes:
                        raise ValueError("Attachment exceeds the download size limit")
                    destination.write(piece)
        except OSError as exc:
            raise TelegramAPIError("download", None, "Local Bot API file could not be read") from exc
        return written

    async def delete_blob(self, file_id: str, message_id: Optional[int]) -> bool:
        if self.mock_mode:
            (self._mock_storage_dir / f"{file_id}.bin").unlink(missing_ok=True)
            return True
        return await self.delete_message(message_id) if message_id else False

    async def pin_message(self, message_id: int):
        if not self.mock_mode:
            await self._execute_request("POST", "pinChatMessage", json={"chat_id": self.channel_id, "message_id": message_id, "disable_notification": True})

    async def delete_message(self, message_id: int) -> bool:
        """Deletes a chunk message from the configured storage chat."""
        if self.mock_mode:
            return True

        try:
            await self._execute_request("POST", "deleteMessage", json={
                "chat_id": self.channel_id,
                "message_id": message_id,
            })
            return True
        except Exception as e:
            logger.warning("Could not delete message %s from Telegram: %s", message_id, e)
            return False

    async def send_notification(self, text: str) -> Optional[int]:
        """Sends an administrative or status message to the storage channel or admin."""
        if self.mock_mode:
            logger.info("[MOCK NOTIFICATION] %s", text)
            return 999

        target_chat = settings.TELEGRAM_ADMIN_USER_ID or self.channel_id
        try:
            resp = await self._execute_request("POST", "sendMessage", json={
                "chat_id": target_chat,
                "text": text,
                "parse_mode": "HTML",
            })
            return resp["result"]["message_id"]
        except Exception as e:
            logger.error("Failed to send Telegram notification: %s", e)
            return None
