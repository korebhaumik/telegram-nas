FROM python:3.12-slim

WORKDIR /app

# Install system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Install python dependencies first for layer caching
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy backend application source
COPY . .

# Ensure data directory and cache subfolder exist
RUN mkdir -p /app/data/cache

ENV PYTHONUNBUFFERED=1 \
    SERVER_HOST="0.0.0.0" \
    SERVER_PORT="8080"

EXPOSE 8080

# Volume mount point for Northflank persistent disk
VOLUME ["/app/data"]

CMD ["python", "main.py"]
