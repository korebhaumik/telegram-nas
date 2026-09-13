import asyncio
import logging
from pathlib import Path
from typing import Optional, Tuple
import httpx
from config import settings

logger = logging.getLogger(__name__)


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

    async def _execute_request(self, method: str, endpoint: str, **kwargs) -> dict:
        url = f"{self.base_url}/bot{self.token}/{endpoint}"
        client = await self.get_client()

        max_retries = 5
        for attempt in range(max_retries):
            try:
                response = await client.request(method, url, **kwargs)
                data = response.json()

                if response.status_code == 429:
                    retry_after = data.get("parameters", {}).get("retry_after", 2)
                    logger.warning("Telegram flood limit hit (429). Retrying after %s seconds...", retry_after)
                    await asyncio.sleep(retry_after)
                    continue

                if not data.get("ok"):
                    error_desc = data.get("description", "Unknown Telegram error")
                    raise RuntimeError(f"Telegram API error ({endpoint}): {error_desc}")

                return data

            except httpx.RequestError as e:
                if attempt == max_retries - 1:
                    raise RuntimeError(f"Failed to communicate with Telegram API: {e}")
                await asyncio.sleep(2 ** attempt)

        raise RuntimeError("Max retries exceeded while calling Telegram API")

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
