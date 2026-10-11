import pytest
from config import settings
from telegram_driver.client import TelegramStorageClient, TelegramPermissionError


@pytest.fixture
def live_style_client(monkeypatch):
    # Stub all API calls below; no real credentials, network, or Telegram writes.
    monkeypatch.setattr(settings, "TELEGRAM_MOCK_MODE", False)
    return TelegramStorageClient(token="123456:unit_test_token", channel_id="12345")


@pytest.mark.asyncio
async def test_private_user_storage_does_not_require_administrator(live_style_client, monkeypatch):
    calls = []
    async def request(method, endpoint, **kwargs):
        calls.append(endpoint)
        if endpoint == "getMe":
            return {"ok": True, "result": {"id": 123456, "username": "test_bot"}}
        if endpoint == "getChat":
            assert kwargs["json"]["chat_id"] == "12345"
            return {"ok": True, "result": {"id": 12345, "type": "private"}}
        pytest.fail("Private chats must not use getChatMember administrator checks")
    monkeypatch.setattr(live_style_client, "_execute_request", request)
    assert (await live_style_client.verify_credentials())["id"] == 123456
    assert calls == ["getMe", "getChat"]


@pytest.mark.asyncio
@pytest.mark.parametrize("chat_type,member,permissions,allowed", [
    ("channel", {"status": "administrator", "can_post_messages": True}, {}, True),
    ("channel", {"status": "administrator", "can_post_messages": False}, {}, False),
    ("channel", {"status": "member"}, {}, False),
    ("supergroup", {"status": "member"}, {"can_send_documents": True, "can_send_messages": False}, True),
    ("group", {"status": "member"}, {"can_send_documents": False}, False),
    ("supergroup", {"status": "restricted", "is_member": True, "can_send_documents": True}, {}, True),
    ("supergroup", {"status": "restricted", "is_member": True, "can_send_documents": False}, {}, False),
    ("supergroup", {"status": "left"}, {}, False),
])
async def test_storage_permissions_depend_on_chat_type(live_style_client, monkeypatch, chat_type, member, permissions, allowed):
    async def request(method, endpoint, **kwargs):
        if endpoint == "getMe":
            return {"ok": True, "result": {"id": 123456}}
        if endpoint == "getChat":
            return {"ok": True, "result": {"type": chat_type, "permissions": permissions}}
        if endpoint == "getChatMember":
            return {"ok": True, "result": member}
        pytest.fail("Unexpected endpoint")
    monkeypatch.setattr(live_style_client, "_execute_request", request)
    if allowed:
        await live_style_client.verify_credentials()
    else:
        with pytest.raises(TelegramPermissionError):
            await live_style_client.verify_credentials()
