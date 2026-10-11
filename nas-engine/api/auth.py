"""Basic login plus short-lived signed sessions for browser media requests."""
import base64
import hashlib
import hmac
import json
import secrets
import time
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.security import HTTPBasicCredentials
from config import settings

async def basic(request: Request):
    if not settings.WEB_AUTH_ENABLED or (request.method == "GET" and request.url.path == "/api/system/health"):
        return None
    parts = request.headers.get("authorization", "").split(None, 1)
    if not parts or parts[0].lower() != "basic":
        return None
    try:
        username, password = base64.b64decode(parts[1], validate=True).decode("utf-8").split(":", 1)
        return HTTPBasicCredentials(username=username, password=password)
    except (ValueError, IndexError):
        raise HTTPException(401, "Invalid Basic credentials", headers={"WWW-Authenticate": 'Basic realm="Telegram NAS", charset="UTF-8"'})
router = APIRouter(prefix="/api/auth", tags=["auth"])
_session_nonce = secrets.token_bytes(32)


def reset_sessions():
    global _session_nonce
    _session_nonce = secrets.token_bytes(32)


def secret():
    return hashlib.sha256((settings.WEB_USERNAME + "\x00" + settings.WEB_PASSWORD).encode() + _session_nonce).digest()


def issue_token(scope="session"):
    payload = base64.urlsafe_b64encode(json.dumps({"exp": int(time.time()) + 8 * 3600, "scope": scope}).encode()).decode().rstrip("=")
    signature = hmac.new(secret(), payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}.{signature}"


def valid_token(token, scope="session"):
    try:
        payload, signature = token.split(".", 1)
        if not hmac.compare_digest(signature, hmac.new(secret(), payload.encode(), hashlib.sha256).hexdigest()):
            return False
        data = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        return data["exp"] > time.time() and data.get("scope") == scope
    except (ValueError, KeyError, TypeError):
        return False


async def require_auth(request: Request, credentials: HTTPBasicCredentials = Depends(basic)):
    origin = request.headers.get("origin")
    if origin and request.method not in ("GET", "HEAD", "OPTIONS"):
        import re
        same_origin = origin.rstrip("/") == str(request.base_url).rstrip("/")
        allowed = origin in settings.CORS_ORIGINS or (settings.CORS_ORIGIN_REGEX and re.fullmatch(settings.CORS_ORIGIN_REGEX, origin))
        if not same_origin and not allowed:
            raise HTTPException(403, "Untrusted request origin")
    if not settings.WEB_AUTH_ENABLED or (request.url.path == "/api/system/health" and request.method == "GET"):
        return
    authorization = request.headers.get("authorization", "")
    token = authorization[7:].strip() if authorization.lower().startswith("bearer ") else ""
    media = request.query_params.get("access_token", "")
    if media and request.method in ("GET", "HEAD") and request.url.path.startswith(("/api/files/download/", "/api/files/stream/")) and valid_token(media, "media"):
        return
    if token and valid_token(token):
        return
    if credentials and secrets.compare_digest(credentials.username.encode(), settings.WEB_USERNAME.encode()) and secrets.compare_digest(credentials.password.encode(), settings.WEB_PASSWORD.encode()):
        return
    raise HTTPException(401, "Authentication required", headers={"WWW-Authenticate": 'Basic realm="Telegram NAS", charset="UTF-8"'})


@router.post("/session", dependencies=[Depends(require_auth)])
async def session():
    return {"access_token": issue_token(), "media_token": issue_token("media"), "expires_in": 8 * 3600}
