import asyncio
import logging
from pathlib import Path
from typing import Optional, Tuple
import httpx
from config import settings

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


class TelegramStorageClient:
    """
    Async client for Telegram Bot API handling chunk uploads, downloads,
    and automatic retry on flood control (HTTP 429).
    """

    def __init__(
        self,
        token: Optional[str] = None,
        channel_id: Optional[str] = None,
        base_url: str = "https://api.telegram.org",
        mock_mode: bool = False,
    ):
        self.token = token or settings.TELEGRAM_BOT_TOKEN
        self.channel_id = channel_id or settings.TELEGRAM_CHANNEL_ID
        self.base_url = base_url.rstrip("/")
        # Detect mock mode if token is dummy
        self.mock_mode = (
            mock_mode
            or not self.token
            or "placeholder" in self.token
            or "your_telegram" in self.token
            or self.token.startswith("mock_")
        )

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
            self._loop = current_loop
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=30.0))
        return self._client

    async def close(self):
        if self._client and not self._client.is_closed:
            await self._client.aclose()

    async def verify_credentials(self) -> dict:
        """
        Validates the Telegram Bot credentials with getMe.
        Returns bot info dict or raises TelegramAPIError.
        """
        if self.mock_mode:
            logger.info("Telegram client in mock mode - skipping live credential verification.")
            return {"id": 0, "is_bot": True, "username": "mock_bot", "first_name": "Mock Bot"}

        try:
            res = await self._execute_request("GET", "getMe")
            bot_user = res.get("result", {})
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
        Uploads an encrypted chunk as a document to the private Telegram channel.
        Returns (tg_file_id, tg_message_id).
        """
        if self.mock_mode:
            mock_id = f"mock_{abs(hash(chunk_name + str(len(chunk_data))))}"
            dest = self._mock_storage_dir / f"{mock_id}.bin"
            dest.write_bytes(chunk_data)
            return mock_id, 1001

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
        Downloads a chunk from Telegram by file_id.
        """
        if self.mock_mode or file_id.startswith("mock_"):
            dest = self._mock_storage_dir / f"{file_id}.bin"
            if not dest.exists():
                raise FileNotFoundError(f"Mock chunk {file_id} not found on disk")
            return dest.read_bytes()

        # Step 1: Call getFile
        file_info = await self._execute_request("POST", "getFile", json={"file_id": file_id})
        file_path = file_info["result"]["file_path"]

        # Step 2: Download raw binary
        download_url = f"{self.base_url}/file/bot{self.token}/{file_path}"
        client = await self.get_client()
        resp = await client.get(download_url)
        resp.raise_for_status()
        return resp.content

    async def delete_message(self, message_id: int) -> bool:
        """Deletes a chunk message from the private channel."""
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
