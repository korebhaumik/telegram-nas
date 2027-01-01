# One image recipe for both builds of the Bun engine. AOT is the default; the fallback is
#   docker build --build-arg COMPILE_FLAGS=--no-aot engine
# Both hold a single executable, so the command, user and volume are the same.
FROM oven/bun:1.5.0-debian AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
ARG COMPILE_FLAGS=""
# Settings come from the environment only, never from a stray .env or bunfig.toml.
RUN bun compile $COMPILE_FLAGS --no-compile-autoload-dotenv --no-compile-autoload-bunfig main.ts --outfile /telegram-nas

FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# The same user and volume as the Python image, so either one can open the vault the other leaves.
RUN groupadd --system --gid 10001 nas \
    && useradd --system --uid 10001 --gid nas --home-dir /app --no-create-home nas
WORKDIR /app
RUN mkdir -p /app/data/cache && chown -R nas:nas /app/data
COPY --from=build /telegram-nas /usr/local/bin/telegram-nas

# The Python image finds these next to main.py. A compiled engine has no such folder.
ENV DATABASE_URL="sqlite+aiosqlite:////app/data/telegram_nas.db" \
    CACHE_DIR="/app/data/cache" \
    SERVER_HOST="0.0.0.0" \
    SERVER_PORT="8080"

EXPOSE 8080
VOLUME ["/app/data"]
USER nas

# /api/system/health is public and returns 503 while Telegram is unreachable.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-${SERVER_PORT:-8080}}/api/system/health" >/dev/null || exit 1

CMD ["telegram-nas"]
