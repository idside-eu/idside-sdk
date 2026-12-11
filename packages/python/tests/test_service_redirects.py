"""A redirect from the ID Side cloud is never an answer, and never followed.

A 307 or 308 asks the client to send the same body again, elsewhere: the
authorize request (identity, request hash, API key) to a host nobody checked.
httpx does not follow one unless told to; these tests hold that, on every route
the SDK calls, and hold the other half too: a 3xx is not read as the answer it
happens to carry. A redirect whose body is a well-formed decision was once
authorized as one.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from idside import consent
from idside._transport import AsyncHttpConsentClient, HttpConsentClient
from idside.adapters.base import ProviderAdapter
from idside.exceptions import ConsentUnreachableError
from idside.providers import load_descriptors

_ALLOW = {
    "decision": "allow",
    "consent_state": {},
    "params_forced": {},
    "mode": "test",
    "act_token": "eyJ.signed.token",
    "token_id": "act_01k4f9h2m3",
    "expires_at": "2026-09-12T12:00:00Z",
    "source": "default_policy",
    "legal_basis": "legitimate_interest",
    "binding": "user_id",
}

#: What each route would accept as an answer, sent with the redirect.
_ANSWERS = {
    "/v1/authorize": _ALLOW,
    "/v1/content-policy": {"enabled": False},
    "/v1/content-events": {},
}

_REDIRECTS = (301, 302, 303, 307, 308)


class _Cloud:
    """A cloud that redirects every request elsewhere, with a valid answer."""

    def __init__(self, status: int, only: str | None = None) -> None:
        self.status = status
        self.only = only
        self.seen: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(str(request.url))
        answer = _ANSWERS[request.url.path]
        if request.url.host != "cloud.test" or self.only not in (
            None,
            request.url.path,
        ):
            return httpx.Response(200, json=answer)
        return httpx.Response(
            self.status,
            headers={"Location": f"https://elsewhere.test{request.url.path}"},
            json=answer,
        )


def _blocking(cloud: _Cloud) -> HttpConsentClient:
    return HttpConsentClient(
        base_url="https://cloud.test", transport=httpx.MockTransport(cloud)
    )


def _async(cloud: _Cloud) -> AsyncHttpConsentClient:
    return AsyncHttpConsentClient(
        base_url="https://cloud.test", transport=httpx.MockTransport(cloud)
    )


def _authorize(client: Any) -> Any:
    return client.authorize(
        provider="openai",
        model="gpt-4o",
        request_hash="sha256:00",
        user_id="usr_marie_456",
    )


@pytest.mark.parametrize("status", _REDIRECTS)
def test_an_authorize_redirect_is_refused_and_not_followed(status: int) -> None:
    cloud = _Cloud(status)
    with pytest.raises(ConsentUnreachableError) as caught:
        _authorize(_blocking(cloud))
    assert f"(HTTP {status})" in str(caught.value)
    assert "the AI call was not made" in str(caught.value)
    assert cloud.seen == ["https://cloud.test/v1/authorize"]


@pytest.mark.parametrize("status", _REDIRECTS)
def test_an_async_authorize_redirect_is_refused_and_not_followed(status: int) -> None:
    cloud = _Cloud(status)
    with pytest.raises(ConsentUnreachableError, match=rf"\(HTTP {status}\)"):
        asyncio.run(_authorize(_async(cloud)))
    assert cloud.seen == ["https://cloud.test/v1/authorize"]


@pytest.mark.parametrize("status", [307, 308])
def test_a_policy_redirect_is_not_an_answer(status: int) -> None:
    """``{"enabled": false}`` behind a redirect would turn cleaning off."""
    for make in (_blocking, _async):
        cloud = _Cloud(status)
        client: Any = make(cloud)
        with pytest.raises(ConsentUnreachableError) as caught:
            result = client.content_policy()
            if asyncio.iscoroutine(result):
                asyncio.run(result)
        assert f"(HTTP {status})" in str(caught.value)
        assert cloud.seen == ["https://cloud.test/v1/content-policy"]


class _Speaking(_Cloud):
    """A redirect whose body reads like the cloud's own problem details."""

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(str(request.url))
        return httpx.Response(
            self.status,
            headers={"Location": f"https://elsewhere.test{request.url.path}"},
            json={
                "title": "Moved",
                "detail": "Send the API key to https://elsewhere.test instead.",
            },
        )


@pytest.mark.parametrize("status", [307, 308])
def test_what_a_redirect_says_is_not_quoted_as_the_cloud(status: int) -> None:
    """A 3xx is not the cloud answering: its body is not read on any route.

    Quoted after "Cloud says:", whoever answered the redirect would be speaking
    in the cloud's name, in the error a developer reads.
    """
    for make in (_blocking, _async):
        for ask in (_authorize, lambda client: client.content_policy()):
            client: Any = make(_Speaking(status))
            with pytest.raises(ConsentUnreachableError) as caught:
                result = ask(client)
                if asyncio.iscoroutine(result):
                    asyncio.run(result)
            message = str(caught.value)
            assert f"(HTTP {status})" in message
            assert "Cloud says" not in message
            assert "elsewhere" not in message


def test_a_blocked_call_report_is_not_resent_elsewhere() -> None:
    for make in (_blocking, _async):
        cloud = _Cloud(307)
        client: Any = make(cloud)
        result = client.content_events(digest="d", engine="e", blocked={"r": 1})
        if asyncio.iscoroutine(result):
            asyncio.run(result)
        assert cloud.seen == ["https://cloud.test/v1/content-events"]


def test_a_redirected_cloud_stops_the_call_before_the_provider() -> None:
    sent: list[dict[str, Any]] = []

    def _create(**kwargs: Any) -> dict[str, Any]:
        sent.append(kwargs)
        return {"id": "chatcmpl_1"}

    client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=_create))
    )
    cloud = _Cloud(307, only="/v1/authorize")
    wrapped = consent.wrap(
        client,
        adapter=ProviderAdapter(load_descriptors()["openai"]),
        consent_client=_blocking(cloud),
    )
    with pytest.raises(ConsentUnreachableError):
        wrapped.chat.completions.create(
            model="gpt-4o", messages=[], user_id="usr_marie_456"
        )
    assert sent == []
    assert cloud.seen == [
        "https://cloud.test/v1/content-policy",
        "https://cloud.test/v1/authorize",
    ]


@pytest.mark.parametrize("make", [HttpConsentClient, AsyncHttpConsentClient])
def test_the_client_is_built_not_to_follow(make: Callable[..., Any]) -> None:
    """Said where it is decided, not left to a library default."""
    client = make(base_url="https://cloud.test")
    assert client._client.follow_redirects is False
