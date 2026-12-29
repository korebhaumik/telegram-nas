import pytest

from api import throttle
from api.throttle import LoginThrottle, MAX_FAILURES, WINDOW_SECONDS, client_key, web_logins, webdav_logins
from config import settings


@pytest.fixture(autouse=True)
def clean_throttles():
    web_logins.reset()
    webdav_logins.reset()
    yield
    web_logins.reset()
    webdav_logins.reset()


def test_window_slides_and_clients_are_separate():
    now = [0]
    logins = LoginThrottle("test", clock=lambda: now[0])
    for second in range(MAX_FAILURES):
        assert logins.retry_after("1.2.3.4") == 0
        now[0] = second
        logins.record_failure("1.2.3.4")
    assert logins.retry_after("1.2.3.4") == WINDOW_SECONDS - (MAX_FAILURES - 1)
    assert logins.retry_after("1.2.3.5") == 0
    now[0] = WINDOW_SECONDS
    assert logins.retry_after("1.2.3.4") == 0
    now[0] = WINDOW_SECONDS * 2
    assert logins.retry_after("1.2.3.4") == 0 and not logins.failures


def test_client_keys_and_memory_bound(monkeypatch):
    assert client_key("2001:db8::1") == client_key("2001:db8::ffff:1") != client_key("2001:db8:0:1::1")
    assert client_key("::ffff:1.2.3.4") == "1.2.3.4"
    assert client_key(None) == "unknown"
    monkeypatch.setattr(throttle, "MAX_CLIENTS", 3)
    logins = LoginThrottle("test")
    for last in range(10):
        logins.record_failure(f"1.2.3.{last}")
    assert list(logins.failures) == ["1.2.3.7", "1.2.3.8", "1.2.3.9"]


@pytest.mark.asyncio
async def test_web_password_guessing_is_blocked_but_sessions_survive(test_client, monkeypatch):
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", True)
    good = (settings.WEB_USERNAME, settings.WEB_PASSWORD)
    token = (await test_client.post("/api/auth/session", auth=good)).json()["access_token"]
    # Neither a missing login nor an expired token is a password guess.
    for _ in range(MAX_FAILURES + 1):
        assert (await test_client.get("/api/files")).status_code == 401
        assert (await test_client.get("/api/files", headers={"Authorization": "Bearer expired"})).status_code == 401
    for _ in range(MAX_FAILURES):
        assert (await test_client.post("/api/auth/session", auth=(settings.WEB_USERNAME, "wrong"))).status_code == 401
    blocked = await test_client.post("/api/auth/session", auth=good)
    assert blocked.status_code == 429
    assert 0 < int(blocked.headers["retry-after"]) <= WINDOW_SECONDS
    assert "Too many failed sign-ins" in blocked.json()["detail"]
    assert (await test_client.get("/api/files", headers={"Authorization": f"Bearer {token}"})).status_code == 200


@pytest.mark.asyncio
async def test_webdav_password_guessing_is_blocked_separately(test_client, monkeypatch):
    monkeypatch.setattr(settings, "WEB_AUTH_ENABLED", True)
    good = (settings.WEBDAV_USERNAME, settings.WEBDAV_PASSWORD)
    for _ in range(MAX_FAILURES + 1):
        assert (await test_client.request("PROPFIND", "/webdav/")).status_code == 401
    assert (await test_client.request("PROPFIND", "/webdav/", auth=good)).status_code == 207
    for _ in range(MAX_FAILURES):
        assert (await test_client.request("PROPFIND", "/webdav/", auth=(settings.WEBDAV_USERNAME, "wrong"))).status_code == 401
    assert (await test_client.request("PROPFIND", "/webdav/", auth=good)).status_code == 429
    assert (await test_client.get("/api/files", auth=(settings.WEB_USERNAME, settings.WEB_PASSWORD))).status_code == 200
