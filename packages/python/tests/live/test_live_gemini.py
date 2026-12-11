"""Live checks against the real Gemini Developer API.

The ``gemini`` descriptor forces ``store`` on ``generate_content`` and its
stream (``retention.conversation``), and only on a client that declared it can
carry it (``requires: "declared"``): a Developer API client whose
``google-genai`` has ``GenerateContentConfig.store`` (2.33.0 and later). The
API still refuses an unknown field, at the top level and inside the generation
config, which is why nothing else is forced; the tests below hold both facts.

``store: false`` keeps the request out of the project's Gemini API logs. It
does not touch the 55-day abuse-monitoring retention, and it does not opt out
of free-tier training.
"""

from __future__ import annotations

import os
from typing import Any

import httpx
import pytest

from idside import consent

from .conftest import (
    TIMEOUT,
    TINY_PROMPT,
    USER_ID,
    StubConsentClient,
    WireLog,
    assert_response_ok,
    require_key,
    skip_if_unaffordable,
)

#: Cheapest model still open to new keys. Google retires these briskly: older
#: `flash-lite` generations answer 404 "no longer available to new users".
MODEL = os.environ.get("IDSIDE_LIVE_GEMINI_MODEL", "gemini-3.1-flash-lite")

_BASE = "https://generativelanguage.googleapis.com/v1beta/models"


def _client(wire: WireLog) -> Any:
    genai = pytest.importorskip("google.genai")
    types = pytest.importorskip("google.genai.types")
    return genai.Client(
        api_key=require_key("GEMINI_API_KEY"),
        http_options=types.HttpOptions(
            client_args={"event_hooks": {"request": [wire.record]}}
        ),
    )


def _raw(body: dict[str, Any]) -> httpx.Response:
    return httpx.post(
        f"{_BASE}/{MODEL}:generateContent",
        headers={
            "x-goog-api-key": require_key("GEMINI_API_KEY"),
            "Content-Type": "application/json",
        },
        json={
            "contents": [{"parts": [{"text": TINY_PROMPT}]}],
            "generationConfig": {"maxOutputTokens": 1},
            **body,
        },
        timeout=TIMEOUT,
    )


def test_gemini_rejects_unknown_top_level_fields() -> None:
    """protojson refuses any field it cannot name — the request never runs.

    This fires *before* the API key is even validated, so a bad injection here
    is a hard failure for every user, not a degraded mode.
    """
    response = _raw({"idside_not_a_real_param": "x"})
    assert response.status_code == 400, response.text
    assert "Unknown name" in response.text


def test_gemini_rejects_unknown_fields_nested_in_the_config() -> None:
    """Strictness reaches into ``generationConfig`` too.

    Which matters because that is where the Gemini adapter merges
    ``params_forced``: only a field the library knows may be forced.
    """
    response = httpx.post(
        f"{_BASE}/{MODEL}:generateContent",
        headers={
            "x-goog-api-key": require_key("GEMINI_API_KEY"),
            "Content-Type": "application/json",
        },
        json={
            "contents": [{"parts": [{"text": TINY_PROMPT}]}],
            "generationConfig": {"maxOutputTokens": 1, "idside_x": 1},
        },
        timeout=TIMEOUT,
    )
    assert response.status_code == 400, response.text
    assert "generation_config" in response.text


def test_gemini_accepts_our_act_token_header(wire: WireLog) -> None:
    """The ACT token rides in ``config.http_options.headers`` and is tolerated."""
    types = pytest.importorskip("google.genai.types")
    client = consent.wrap(_client(wire), consent_client=StubConsentClient())
    try:
        client.models.generate_content(
            model=MODEL,
            contents=TINY_PROMPT,
            config=types.GenerateContentConfig(max_output_tokens=1),
            user_id=USER_ID,
        )
    except Exception as exc:
        skip_if_unaffordable(exc)
        raise

    assert wire.last.header("X-AI-Consent-Token")


def test_gemini_a_forced_store_false_reaches_the_api(wire: WireLog) -> None:
    """The client declares ``store``, the forced ``false`` leaves, the call works.

    The adapter merges ``params_forced`` into ``config``; google-genai sends
    ``config.store`` as a top-level ``store``, where the API reads it. A
    library older than the field would refuse the config before sending — and
    such a client declares nothing, so nothing is forced on it.
    """
    types = pytest.importorskip("google.genai.types")
    if "store" not in types.GenerateContentConfig.model_fields:
        pytest.skip("this google-genai predates `store`: the client declares nothing")
    cloud = StubConsentClient({"store": False})
    client = consent.wrap(_client(wire), consent_client=cloud)
    try:
        client.models.generate_content(
            model=MODEL,
            contents=TINY_PROMPT,
            config=types.GenerateContentConfig(max_output_tokens=1, store=True),
            user_id=USER_ID,
        )
    except Exception as exc:
        skip_if_unaffordable(exc)
        raise

    assert cloud.calls[0]["declared_params"] == ("store",)
    assert wire.last.body["store"] is False, "store must land at the TOP level"
    assert "store" not in wire.last.body.get("generationConfig", {})


def test_gemini_rest_api_accepts_store_directly() -> None:
    """Same fact, independent of the client: the REST API takes ``store``.

    Kept separate so a future google-genai regression cannot be mistaken for the
    API having dropped the parameter.
    """
    response = _raw({"store": False})
    assert_response_ok(response)
