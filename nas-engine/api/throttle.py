"""Slow down password guessing: too many failed sign-ins lock a client out for a while."""
import ipaddress
import logging
import math
import time
from collections import deque

from fastapi import HTTPException

logger = logging.getLogger("telegram_nas.auth")

MAX_FAILURES = 10
WINDOW_SECONDS = 300
# Bounds memory if failures arrive from very many addresses.
MAX_CLIENTS = 10_000


def client_key(host):
    """One bucket per IPv4 address or IPv6 /64, which is what a single customer controls."""
    try:
        address = ipaddress.ip_address(host or "")
    except ValueError:
        return host or "unknown"
    if address.version == 6:
        if address.ipv4_mapped:
            return str(address.ipv4_mapped)
        return str(ipaddress.ip_network((address, 64), strict=False))
    return str(address)


class LoginThrottle:
    """Failures per client in a sliding window. Only used from the event loop."""

    def __init__(self, name, clock=time.monotonic):
        self.name = name
        self.clock = clock
        self.failures = {}

    def retry_after(self, host):
        """Seconds until this client may try a password again; 0 if it may now."""
        key = client_key(host)
        recent = self.failures.get(key)
        if not recent:
            return 0
        now = self.clock()
        while recent and recent[0] <= now - WINDOW_SECONDS:
            recent.popleft()
        if not recent:
            del self.failures[key]
            return 0
        return math.ceil(recent[0] + WINDOW_SECONDS - now) if len(recent) >= MAX_FAILURES else 0

    def check(self, host):
        wait = self.retry_after(host)
        if wait:
            raise HTTPException(429, f"Too many failed sign-ins. Try again in {math.ceil(wait / 60)} min.", headers={"Retry-After": str(wait)})

    def record_failure(self, host):
        key = client_key(host)
        # Re-insert so the dict stays ordered by latest failure and the oldest is dropped first.
        recent = self.failures.pop(key, None) or deque(maxlen=MAX_FAILURES)
        recent.append(self.clock())
        self.failures[key] = recent
        if len(self.failures) > MAX_CLIENTS:
            del self.failures[next(iter(self.failures))]
        if len(recent) == MAX_FAILURES:
            logger.warning("Too many failed %s sign-ins from %s; blocking its password attempts", self.name, key)

    def reset(self):
        self.failures.clear()


# Separate counters, so a stale Finder password cannot lock the same person out of the dashboard.
web_logins = LoginThrottle("web")
webdav_logins = LoginThrottle("WebDAV")
