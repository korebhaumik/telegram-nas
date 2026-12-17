FROM python:3.12-slim

# Pinned uv binary for installing exactly what uv.lock records.
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Unprivileged runtime user. Existing volumes written by the old root image
# must be chowned to this UID once (see README, "Docker deployment").
RUN groupadd --system --gid 10001 nas \
    && useradd --system --uid 10001 --gid nas --home-dir /app --no-create-home nas

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    PATH="/opt/venv/bin:$PATH"

# Dependencies first for layer caching; --no-dev keeps pytest out of the image.
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project --no-cache

COPY --chown=nas:nas . .

RUN mkdir -p /app/data/cache && chown -R nas:nas /app/data

ENV PYTHONUNBUFFERED=1 \
    SERVER_HOST="0.0.0.0" \
    SERVER_PORT="8080"

EXPOSE 8080

VOLUME ["/app/data"]

USER nas

# /api/system/health is public and returns 503 while Telegram is unreachable.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-${SERVER_PORT:-8080}}/api/system/health" >/dev/null || exit 1

CMD ["python", "main.py"]
