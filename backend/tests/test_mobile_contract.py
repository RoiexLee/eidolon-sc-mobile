"""Mobile authentication, security invariants, private media cache headers and error codes.

Locks the minimal backend contract that `eidolon-sc-mobile` (iOS SideStore + Android APK)
depends on so future upstream syncs never silently break mobile clients.
"""

import base64
import hashlib
import io
import secrets
from dataclasses import replace
from urllib.parse import parse_qs, urlsplit

import httpx
from PIL import Image

from eidolon.config import Settings
from eidolon.mobile_auth import MOBILE_CALLBACK_URL, MOBILE_STATE_PREFIX
from eidolon.sessions import SESSION_COOKIE
from tests.conftest import ClientFactory, agree_to_terms, github_identity
from tests.fakes import FakeClock, FakeIdentityProvider, FakeLLM
from tests.test_text_turn import start_conversation


def _pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


async def _mobile_dev_token(client: httpx.AsyncClient, name: str = "producer") -> str:
    res = await client.post(
        "/api/auth/dev-login", params={"client": "mobile"}, json={"name": name}
    )
    assert res.status_code == 200, res.text
    assert "set-cookie" not in res.headers
    token = res.json()["token"]
    assert isinstance(token, str) and len(token) > 16
    return token


async def test_providers_advertises_mobile_auth(make_client: ClientFactory):
    visitor = make_client(FakeLLM(), user=None)
    body = (await visitor.get("/api/auth/providers")).json()
    assert body["mobile_auth"] is True


async def test_bearer_session_works_without_origin_and_never_sets_cookies(
    make_client: ClientFactory, settings: Settings
):
    clock = FakeClock()
    prod_like = replace(settings, dev_login=True)
    client = make_client(FakeLLM(), user=None, settings=prod_like, clock=clock)
    client.headers.pop("Origin", None)

    token = await _mobile_dev_token(client, "mobile-user")
    auth = {"Authorization": f"Bearer {token}"}

    # Unconsented user still hits 428, then consents and uses mutating routes with no Origin.
    assert (await client.get("/api/account", headers=auth)).status_code == 428
    consent = await client.post(
        "/api/account/consent",
        json={"agree_to_terms": True, "at_least_13": True},
        headers=auth,
    )
    assert consent.status_code == 204
    assert "set-cookie" not in consent.headers

    created = await client.post(
        "/api/conversations", json={"character_id": "mano"}, headers=auth
    )
    assert created.status_code == 201
    assert "set-cookie" not in created.headers

    # Sliding renewal happens in DB without emitting Set-Cookie on Bearer requests.
    clock.advance(hours=2)
    account = await client.get("/api/account", headers=auth)
    assert account.status_code == 200
    assert "set-cookie" not in account.headers


async def test_invalid_bearer_never_falls_back_to_session_cookie(make_client: ClientFactory):
    browser = make_client(FakeLLM())  # has valid SESSION_COOKIE + Origin
    assert (await browser.get("/api/account")).status_code == 200

    res = await browser.get("/api/account", headers={"Authorization": "Bearer invalid-token"})
    assert res.status_code == 401

    malformed = await browser.get("/api/account", headers={"Authorization": "Basic abc"})
    assert malformed.status_code == 401


async def test_cookie_plus_bearer_still_enforces_origin_csrf(make_client: ClientFactory):
    browser = make_client(FakeLLM())
    token = await _mobile_dev_token(browser, "producer")
    browser.headers.pop("Origin", None)

    # Carrying SESSION_COOKIE without Origin must still 403 even with a valid Bearer header.
    res = await browser.post(
        "/api/conversations",
        json={"character_id": "mano"},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert res.status_code == 403


async def test_admin_console_rejects_bearer_tokens_with_404(make_client: ClientFactory):
    browser = make_client(FakeLLM())  # dev_login=True -> every signed-in user is admin
    assert (await browser.get("/api/admin")).status_code == 200

    mobile = make_client(FakeLLM(), user=None)
    token = await _mobile_dev_token(mobile, "producer")
    auth = {"Authorization": f"Bearer {token}"}
    await mobile.post(
        "/api/account/consent",
        json={"agree_to_terms": True, "at_least_13": True},
        headers=auth,
    )
    assert (await mobile.get("/api/account", headers=auth)).json()["is_admin"] is True
    assert (await mobile.get("/api/admin", headers=auth)).status_code == 404


async def test_bearer_logout_revokes_session_without_set_cookie(make_client: ClientFactory):
    mobile = make_client(FakeLLM(), user=None)
    mobile.headers.pop("Origin", None)
    token = await _mobile_dev_token(mobile, "logout-user")
    auth = {"Authorization": f"Bearer {token}"}
    await mobile.post(
        "/api/account/consent",
        json={"agree_to_terms": True, "at_least_13": True},
        headers=auth,
    )
    assert (await mobile.get("/api/account", headers=auth)).status_code == 200

    out = await mobile.post("/api/auth/logout", headers=auth)
    assert out.status_code == 204
    assert "set-cookie" not in out.headers
    assert (await mobile.get("/api/account", headers=auth)).status_code == 401


async def test_bearer_logout_everywhere_and_delete_omit_set_cookie(make_client: ClientFactory):
    mobile = make_client(FakeLLM(), user=None)
    mobile.headers.pop("Origin", None)
    token1 = await _mobile_dev_token(mobile, "multi-user")
    token2 = await _mobile_dev_token(mobile, "multi-user")
    auth1 = {"Authorization": f"Bearer {token1}"}
    auth2 = {"Authorization": f"Bearer {token2}"}
    await mobile.post(
        "/api/account/consent",
        json={"agree_to_terms": True, "at_least_13": True},
        headers=auth1,
    )

    everywhere = await mobile.post("/api/account/logout-everywhere", headers=auth1)
    assert everywhere.status_code == 204
    assert "set-cookie" not in everywhere.headers
    assert (await mobile.get("/api/account", headers=auth2)).status_code == 401

    token3 = await _mobile_dev_token(mobile, "multi-user")
    deleted = await mobile.post(
        "/api/account/delete",
        json={"confirm": True},
        headers={"Authorization": f"Bearer {token3}"},
    )
    assert deleted.status_code == 204
    assert "set-cookie" not in deleted.headers


async def test_mobile_oauth_pkce_full_flow_and_single_use_exchange(
    make_client: ClientFactory, github: FakeIdentityProvider
):
    clock = FakeClock()
    client = make_client(FakeLLM(), user=None, clock=clock)
    client.headers.pop("Origin", None)
    verifier, challenge = _pkce_pair()

    # Missing PKCE or link=true is rejected cleanly.
    assert (await client.get("/api/auth/github/start", params={"client": "mobile"})).status_code == 422
    assert (
        await client.get(
            "/api/auth/github/start",
            params={
                "client": "mobile",
                "link": "1",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            },
        )
    ).status_code == 422

    start = await client.get(
        "/api/auth/github/start",
        params={
            "client": "mobile",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        },
    )
    assert start.status_code == 302
    [state] = parse_qs(urlsplit(start.headers["location"]).query)["state"]
    assert state.startswith(MOBILE_STATE_PREFIX)

    provider_code = github.will_identify(github_identity())
    cb = await client.get(
        "/api/auth/github/callback", params={"code": provider_code, "state": state}
    )
    assert cb.status_code == 302
    assert SESSION_COOKIE not in client.cookies
    location = cb.headers["location"]
    assert location.startswith(f"{MOBILE_CALLBACK_URL}?")
    [auth_code] = parse_qs(urlsplit(location).query)["code"]

    # Wrong verifier atomically burns the code so replay fails even with the right verifier.
    wrong_verifier, _ = _pkce_pair()
    bad = await client.post(
        "/api/auth/exchange", json={"code": auth_code, "code_verifier": wrong_verifier}
    )
    assert bad.status_code == 401
    replay = await client.post(
        "/api/auth/exchange", json={"code": auth_code, "code_verifier": verifier}
    )
    assert replay.status_code == 401

    # Fresh sign-in with matching verifier returns a working Bearer token.
    start2 = await client.get(
        "/api/auth/github/start",
        params={
            "client": "mobile",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        },
    )
    [state2] = parse_qs(urlsplit(start2.headers["location"]).query)["state"]
    cb2 = await client.get(
        "/api/auth/github/callback",
        params={"code": github.will_identify(github_identity()), "state": state2},
    )
    [auth_code2] = parse_qs(urlsplit(cb2.headers["location"]).query)["code"]

    ok = await client.post(
        "/api/auth/exchange", json={"code": auth_code2, "code_verifier": verifier}
    )
    assert ok.status_code == 200
    assert "set-cookie" not in ok.headers
    token = ok.json()["token"]
    assert (await client.get("/api/account", headers={"Authorization": f"Bearer {token}"})).status_code == 428


async def test_mobile_oauth_lost_state_still_redirects_back_to_app(
    make_client: ClientFactory,
):
    # Even without STATE_COOKIE or after a restart, the `m.` prefix routes errors back to app.
    client = make_client(FakeLLM(), user=None)
    res = await client.get(
        "/api/auth/github/callback", params={"code": "abc", "state": f"{MOBILE_STATE_PREFIX}lost"}
    )
    assert res.status_code == 302
    assert res.headers["location"] == f"{MOBILE_CALLBACK_URL}?error=state"


async def test_mobile_oauth_code_expires_after_60_seconds(
    make_client: ClientFactory, github: FakeIdentityProvider
):
    clock = FakeClock()
    client = make_client(FakeLLM(), user=None, clock=clock)
    verifier, challenge = _pkce_pair()
    start = await client.get(
        "/api/auth/github/start",
        params={
            "client": "mobile",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        },
    )
    [state] = parse_qs(urlsplit(start.headers["location"]).query)["state"]
    cb = await client.get(
        "/api/auth/github/callback",
        params={"code": github.will_identify(github_identity()), "state": state},
    )
    [auth_code] = parse_qs(urlsplit(cb.headers["location"]).query)["code"]

    clock.advance(seconds=61)
    expired = await client.post(
        "/api/auth/exchange", json={"code": auth_code, "code_verifier": verifier}
    )
    assert expired.status_code == 401


async def test_conflict_error_codes_for_mobile_dispatch(
    make_client: ClientFactory, github: FakeIdentityProvider
):
    client = make_client(FakeLLM())
    conv_id = await start_conversation(client)
    res = await client.delete(f"/api/conversations/{conv_id}")
    assert res.status_code == 409
    assert res.json() == {"detail": "当前对话不能删除", "code": "is_current"}

    oauth_client = make_client(FakeLLM(), user=None)
    start = await oauth_client.get("/api/auth/github/start")
    [state] = parse_qs(urlsplit(start.headers["location"]).query)["state"]
    await oauth_client.get(
        "/api/auth/github/callback",
        params={"code": github.will_identify(github_identity()), "state": state},
    )
    await agree_to_terms(oauth_client)
    unlink = await oauth_client.delete("/api/account/sign-in-methods/github")
    assert unlink.status_code == 409
    assert unlink.json()["code"] == "last_sign_in_method"


async def test_private_media_returns_no_store_for_bearer_requests(make_client: ClientFactory):
    browser = make_client(FakeLLM())
    # Upload a sponsor PNG as admin and verify Cookie vs Bearer cache-control split.
    buf = io.BytesIO()
    Image.new("RGB", (32, 32), "white").save(buf, "PNG")
    up = await browser.put(
        "/api/admin/sponsor/image",
        content=buf.getvalue(),
        headers={"Content-Type": "application/octet-stream"},
    )
    assert up.status_code == 200, up.text
    version = up.json()["image_at"]
    assert (await browser.put("/api/admin/sponsor", json={"enabled": True})).status_code == 200

    cookie_res = await browser.get("/api/sponsor/image", params={"v": version})
    assert cookie_res.status_code == 200
    assert "immutable" in cookie_res.headers["cache-control"]

    mobile = make_client(FakeLLM(), user=None)
    token = await _mobile_dev_token(mobile, "producer")
    bearer_res = await mobile.get(
        "/api/sponsor/image",
        params={"v": version},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert bearer_res.status_code == 200
    assert bearer_res.headers["cache-control"] == "private, no-store"


async def test_invalid_exchange_flood_rate_limits_probes_without_blocking_legitimate_codes(
    make_client: ClientFactory, github: FakeIdentityProvider
):
    from eidolon.mobile_auth import MAX_INVALID_EXCHANGES_PER_WINDOW

    clock = FakeClock()
    client = make_client(FakeLLM(), user=None, clock=clock)
    verifier, challenge = _pkce_pair()
    start = await client.get(
        "/api/auth/github/start",
        params={
            "client": "mobile",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        },
    )
    [state] = parse_qs(urlsplit(start.headers["location"]).query)["state"]
    cb = await client.get(
        "/api/auth/github/callback",
        params={"code": github.will_identify(github_identity()), "state": state},
    )
    [valid_code] = parse_qs(urlsplit(cb.headers["location"]).query)["code"]

    # Flood invalid probes from the same reverse-proxy IP.
    for _ in range(MAX_INVALID_EXCHANGES_PER_WINDOW):
        bad = await client.post(
            "/api/auth/exchange", json={"code": "not-a-real-code", "code_verifier": verifier}
        )
        assert bad.status_code == 401
    limited = await client.post(
        "/api/auth/exchange", json={"code": "not-a-real-code", "code_verifier": verifier}
    )
    assert limited.status_code == 429

    # A legitimate 256-bit issued code from the same proxy IP must still succeed (no site-wide DoS).
    ok = await client.post(
        "/api/auth/exchange", json={"code": valid_code, "code_verifier": verifier}
    )
    assert ok.status_code == 200
    assert "token" in ok.json()


async def test_smallwebrtc_keepalive_timeout_contract():
    """Guard against silent pipecat-ai upgrades changing the 3s ping keepalive rule."""
    import inspect
    from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection

    src = inspect.getsource(SmallWebRTCConnection.is_connected)
    assert "_last_received_time" in src
