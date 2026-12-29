"""Mobile OAuth (PKCE S256) short-lived state and one-time authorization code store.

Browser sign-in stays on `STATE_COOKIE` in `account_api.py` untouched. Mobile clients use
the system browser (`ASWebAuthenticationSession` / Chrome Custom Tabs) with a custom URL
scheme callback (`eidolon-sc://auth/callback`) and trade a 60-second, single-use PKCE
authorization code for a regular Bearer session token at `POST /api/auth/exchange`.

Like calls and bar visits, this state lives in the single backend process's memory and is
bounded to `MAX_PENDING` entries so anonymous traffic cannot exhaust memory.
"""

from __future__ import annotations

import base64
import hashlib
import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta
from urllib.parse import urlencode

from eidolon.clock import Clock

MOBILE_CALLBACK_URL = "eidolon-sc://auth/callback"
"""The only redirect target the mobile OAuth flow ever sends the system browser back to."""

MOBILE_STATE_PREFIX = "m."
"""Prefix on every mobile OAuth `state` so callbacks still route back to the app even if
the state cookie was lost or the server restarted while the user was at the provider."""

MOBILE_STATE_LIFETIME = timedelta(seconds=600)
MOBILE_CODE_LIFETIME = timedelta(seconds=60)
MAX_PENDING = 2000

FAILURE_WINDOW = timedelta(seconds=60)
MAX_INVALID_EXCHANGES_PER_WINDOW = 30
MAX_FAILURE_BUCKETS = 2048


class ExchangeRateLimited(Exception):
    """Too many invalid `/api/auth/exchange` guesses from the same source within `FAILURE_WINDOW`."""

_PKCE_CHALLENGE = re.compile(r"^[A-Za-z0-9_-]{43,128}$")
_PKCE_VERIFIER = re.compile(r"^[A-Za-z0-9._~-]{43,128}$")


def valid_pkce_challenge(value: str | None) -> bool:
    return bool(value and _PKCE_CHALLENGE.fullmatch(value))


def verify_pkce_s256(verifier: str, challenge: str) -> bool:
    if not _PKCE_VERIFIER.fullmatch(verifier) or not _PKCE_CHALLENGE.fullmatch(challenge):
        return False
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    computed = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return secrets.compare_digest(computed, challenge)


def is_mobile_state(state: str | None) -> bool:
    return bool(state and state.startswith(MOBILE_STATE_PREFIX))


def mobile_callback_url(*, code: str | None = None, error: str | None = None) -> str:
    params: dict[str, str] = {}
    if code is not None:
        params["code"] = code
    if error is not None:
        params["error"] = error
    return f"{MOBILE_CALLBACK_URL}?{urlencode(params)}" if params else MOBILE_CALLBACK_URL


@dataclass(frozen=True)
class PendingMobileState:
    provider: str
    code_challenge: str
    invite: str
    expires_at: datetime


@dataclass(frozen=True)
class PendingMobileCode:
    user_id: str
    code_challenge: str
    expires_at: datetime


class MobileAuthStore:
    """Bounded in-memory TTL store for mobile OAuth states and one-time exchange codes."""

    def __init__(self, clock: Clock, max_pending: int = MAX_PENDING) -> None:
        self._clock = clock
        self._max_pending = max_pending
        self._states: dict[str, PendingMobileState] = {}
        self._codes: dict[str, PendingMobileCode] = {}
        self._invalid_attempts: dict[str, list[datetime]] = {}

    def _prune(self, now: datetime) -> None:
        expired_states = [k for k, v in self._states.items() if v.expires_at <= now]
        for k in expired_states:
            del self._states[k]
        expired_codes = [k for k, v in self._codes.items() if v.expires_at <= now]
        for k in expired_codes:
            del self._codes[k]
        cutoff = now - FAILURE_WINDOW
        stale_buckets: list[str] = []
        for bucket, stamps in self._invalid_attempts.items():
            fresh = [t for t in stamps if t > cutoff]
            if fresh:
                self._invalid_attempts[bucket] = fresh
            else:
                stale_buckets.append(bucket)
        for bucket in stale_buckets:
            del self._invalid_attempts[bucket]

    def _record_invalid_attempt(self, bucket: str, now: datetime) -> None:
        cutoff = now - FAILURE_WINDOW
        stamps = [t for t in self._invalid_attempts.get(bucket, []) if t > cutoff]
        if bucket not in self._invalid_attempts and len(self._invalid_attempts) >= MAX_FAILURE_BUCKETS:
            self._prune(now)
            while len(self._invalid_attempts) >= MAX_FAILURE_BUCKETS:
                oldest = next(iter(self._invalid_attempts))
                del self._invalid_attempts[oldest]
        stamps.append(now)
        self._invalid_attempts[bucket] = stamps

    def _is_invalid_rate_limited(self, bucket: str, now: datetime) -> bool:
        cutoff = now - FAILURE_WINDOW
        stamps = [t for t in self._invalid_attempts.get(bucket, []) if t > cutoff]
        if stamps:
            self._invalid_attempts[bucket] = stamps
        else:
            self._invalid_attempts.pop(bucket, None)
        return len(stamps) >= MAX_INVALID_EXCHANGES_PER_WINDOW

    def _evict_if_full(self, table: dict[str, object]) -> None:
        while len(table) >= self._max_pending:
            oldest = next(iter(table))
            del table[oldest]

    def issue_state(self, provider: str, code_challenge: str, invite: str) -> str:
        now = self._clock()
        self._prune(now)
        self._evict_if_full(self._states)  # type: ignore[arg-type]
        state = f"{MOBILE_STATE_PREFIX}{secrets.token_urlsafe(24)}"
        self._states[state] = PendingMobileState(
            provider=provider,
            code_challenge=code_challenge,
            invite=invite,
            expires_at=now + MOBILE_STATE_LIFETIME,
        )
        return state

    def consume_state(self, state: str, provider: str) -> PendingMobileState | None:
        now = self._clock()
        pending = self._states.pop(state, None)
        if pending is None or pending.expires_at <= now or pending.provider != provider:
            return None
        return pending

    def issue_code(self, user_id: str, code_challenge: str) -> str:
        now = self._clock()
        self._prune(now)
        self._evict_if_full(self._codes)  # type: ignore[arg-type]
        code = secrets.token_urlsafe(32)
        self._codes[code] = PendingMobileCode(
            user_id=user_id,
            code_challenge=code_challenge,
            expires_at=now + MOBILE_CODE_LIFETIME,
        )
        return code

    def exchange_code(
        self, code: str, code_verifier: str, *, bucket: str = "unknown"
    ) -> str | None:
        """Atomically consume `code` and verify PKCE S256; return `user_id` on match.

        Valid 256-bit issued codes are always served directly so anonymous invalid-code probes
        sharing a reverse-proxy IP (e.g. `127.0.0.1`) can never DoS legitimate mobile sign-ins.
        Invalid/expired probes are rate-limited per bounded bucket.
        """
        now = self._clock()
        pending = self._codes.pop(code, None)
        if pending is None or pending.expires_at <= now:
            if self._is_invalid_rate_limited(bucket, now):
                raise ExchangeRateLimited()
            self._record_invalid_attempt(bucket, now)
            return None
        if not verify_pkce_s256(code_verifier, pending.code_challenge):
            self._record_invalid_attempt(bucket, now)
            return None
        return pending.user_id
