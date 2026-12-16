import asyncio
from types import SimpleNamespace
import pytest
from config import settings
from telegram_driver import bot as bot_module
from telegram_driver.bot import NasBot, parse_command

ADMIN = 12345  # conftest's TELEGRAM_ADMIN_USER_ID


class FakeApi:
    """Records Bot API calls; no network."""
    def __init__(self, updates=()):
        self.calls, self.updates, self.downloads = [], list(updates), []

    async def call(self, endpoint, **params):
        self.calls.append((endpoint, params))
        if endpoint == "getMe":
            return {"username": "nas_bot"}
        if endpoint == "getUpdates":
            if self.updates:
                return [self.updates.pop(0)]
            raise asyncio.CancelledError
        if endpoint == "sendMessage":
            return {"chat": {"id": params["chat_id"]}, "message_id": 77}
        return True

    async def download_file_to(self, file_id, destination, max_bytes):
        self.downloads.append(file_id)
        destination.write(b"attachment-bytes")
        return 16

    async def close(self):
        pass

    def sent(self):
        return [p["text"] for e, p in self.calls if e in ("sendMessage", "editMessageText")]


def message(text=None, sender=ADMIN, **extra):
    return {"message_id": 1, "chat": {"id": sender}, "from": {"id": sender}, **({"text": text} if text else {}), **extra}


def test_parse_command_honours_bot_mentions():
    assert parse_command("/ls /Docs", "nas_bot") == ("ls", "/Docs")
    assert parse_command("/ls@NAS_bot", "nas_bot") == ("ls", "")
    assert parse_command("/ls@other_bot", "nas_bot") is None
    assert parse_command("hello", "nas_bot") is None


@pytest.mark.asyncio
async def test_unauthorized_users_get_no_data_or_uploads(monkeypatch):
    api = FakeApi()
    bot = NasBot(api)
    async def forbidden(*args, **kwargs):
        pytest.fail("unauthorized message reached a handler")
    monkeypatch.setattr(bot, "cmd_status", forbidden)
    monkeypatch.setattr(bot, "store_attachment", forbidden)
    await bot.handle(message("/status", sender=999))
    await bot.handle(message(sender=999, document={"file_id": "x", "file_unique_id": "u"}))
    await bot.handle(message("/start", sender=999))
    assert api.sent() == ["Unauthorized. Configure TELEGRAM_ADMIN_USER_ID for this private bot."]


@pytest.mark.asyncio
async def test_polling_confirms_offsets_and_dispatches_messages(monkeypatch):
    api = FakeApi([{"update_id": 10, "message": message("/help")}, {"update_id": 11, "channel_post": {}}])
    bot = NasBot(api)
    with pytest.raises(asyncio.CancelledError):
        await bot.run()
    await asyncio.gather(*bot._tasks)
    polls = [p for e, p in api.calls if e == "getUpdates"]
    assert "offset" not in polls[0] and polls[1]["offset"] == 11 and polls[2]["offset"] == 12
    assert polls[0]["allowed_updates"] == ["message"]
    assert any("Telegram NAS" in text for text in api.sent())


@pytest.mark.asyncio
async def test_attachment_is_streamed_into_inbox(monkeypatch):
    stored = {}
    class FakeUpload:
        def __init__(self, *args):
            pass
        async def upload(self, reader, parent, name, mime):
            stored.update(data=await reader.read(), parent=parent, name=name, mime=mime)
            return SimpleNamespace(path=f"{parent}/{name}", size=16)
    monkeypatch.setattr(bot_module, "UploadService", FakeUpload)
    api = FakeApi()
    await NasBot(api).handle(message(document={"file_id": "f1", "file_unique_id": "u1", "file_name": "a.pdf",
                                               "mime_type": "application/pdf", "file_size": 16}))
    assert api.downloads == ["f1"]
    assert stored == {"data": b"attachment-bytes", "parent": "/Inbox", "name": "a.pdf", "mime": "application/pdf"}
    assert "Stored <code>/Inbox/a.pdf</code>" in api.sent()[-1]


@pytest.mark.asyncio
async def test_oversized_attachment_is_rejected_without_download():
    api = FakeApi()
    await NasBot(api).handle(message(document={"file_id": "big", "file_unique_id": "u", "file_size": 50 * 1024 * 1024}))
    assert api.downloads == []
    assert "exceeds" in api.sent()[0]


def test_bot_enabled_requires_admin_and_live_mode(monkeypatch):
    monkeypatch.setattr(settings, "TELEGRAM_MOCK_MODE", False)
    monkeypatch.setattr(settings, "TELEGRAM_BOT_TOKEN", "123:abc")
    monkeypatch.setattr(settings, "TELEGRAM_ADMIN_USER_ID", "1")
    assert settings.bot_enabled
    monkeypatch.setattr(settings, "TELEGRAM_ADMIN_USER_ID", "")
    assert not settings.bot_enabled
