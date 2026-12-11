"""A parameter forced only on a client that declared it can carry it.

Some parameters reach only some clients: ``store`` in Gemini's generation
config is carried from ``google-genai`` 2.33.0, and Vertex AI mode refuses it.
The descriptor marks such a parameter ``requires: "declared"``. The SDK reads
off the wrapped client whether it can carry it, and says so in the authorize
request (``declared_params``); the cloud forces it on that client only. A
client that declares nothing gets what every client got before, and its proof
records that the refusal was not applied on that call.

What is held here, against the installed ``google-genai`` and real clients
whose transport is a recording stub:

- the reading is a fact about the client, never an option (``wrap()`` has no
  argument for it), and anything unreadable declares nothing;
- the authorize body gains ``declared_params`` only when there is something to
  declare: every other call sends exactly the body it sent before;
- a forced ``store: false`` leaves on the wire, over the caller's own
  ``store: true``, which is hashed as written;
- a forced parameter the call did not declare stops the call before anything
  is sent to the provider, instead of failing inside the provider's library.
"""

from __future__ import annotations

import inspect
import json
import logging
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from idside import consent
from idside._transport import ConsentDecision, HttpConsentClient
from idside.adapters import GeminiAdapter, ProviderAdapter, gemini
from idside.exceptions import ConsentTokenError
from idside.providers import load_descriptors

genai = pytest.importorskip("google.genai")
genai_types = pytest.importorskip("google.genai.types")

_GEMINI_OK = {
    "candidates": [
        {
            "content": {"role": "model", "parts": [{"text": "ok"}]},
            "finishReason": "STOP",
        }
    ]
}
_ALLOW = {
    "decision": "allow",
    "consent_state": {"retention.conversation": False},
    "params_forced": {},
    "mode": "test",
    "act_token": "act.jwt.token",
    "token_id": "act_01k4f9h2m3",
    "expires_at": "2026-09-12T12:00:00Z",
    "source": "default_policy",
    "legal_basis": "legitimate_interest",
    "binding": "user_id",
}


class _Wire:
    """Every request that would have reached Google."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []

    def transport(self) -> httpx.MockTransport:
        def handler(request: httpx.Request) -> httpx.Response:
            request.read()
            self.requests.append(request)
            if request.url.path.endswith(":streamGenerateContent"):
                return httpx.Response(
                    200,
                    content=b"data: " + json.dumps(_GEMINI_OK).encode() + b"\r\n\r\n",
                    headers={"content-type": "text/event-stream"},
                )
            return httpx.Response(200, json=_GEMINI_OK)

        return httpx.MockTransport(handler)

    def body(self, index: int = -1) -> dict[str, Any]:
        return dict(json.loads(self.requests[index].content))


class _Cloud:
    """The real HTTP consent client, on a stubbed cloud that records each body."""

    def __init__(self, forced: dict[str, Any] | None = None) -> None:
        self.forced = forced or {}
        self.bodies: list[dict[str, Any]] = []

    def client(self) -> HttpConsentClient:
        def answer(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/v1/content-policy":
                return httpx.Response(200, json={"enabled": False})
            body = json.loads(request.content)
            self.bodies.append(body)
            binding = "user_id" if "user_id" in body else "api_key"
            return httpx.Response(
                200,
                json={**_ALLOW, "params_forced": self.forced, "binding": binding},
            )

        return HttpConsentClient(
            base_url="https://cloud.declared.test",
            transport=httpx.MockTransport(answer),
        )


def _gemini(wire: _Wire, **kwargs: Any) -> Any:
    return genai.Client(
        api_key="AIza-test-declared",  # pragma: allowlist secret
        http_options=genai_types.HttpOptions(
            httpx_client=httpx.Client(transport=wire.transport()),
        ),
        **kwargs,
    )


def _vertex(wire: _Wire, flag: str = "vertexai") -> Any:
    return _gemini(wire, **{flag: True})


def _drain(stream: Any) -> None:
    for _chunk in stream:
        pass


def _descriptor() -> Any:
    return load_descriptors()["gemini"]


# --- The descriptor ----------------------------------------------------------


def test_the_descriptor_names_what_a_gemini_call_site_must_declare() -> None:
    descriptor = _descriptor()
    for site in descriptor.call_sites:
        assert site.declarable_params == frozenset({"store"}), site.id


def test_no_other_provider_has_anything_to_declare() -> None:
    for name, descriptor in load_descriptors().items():
        if name == "gemini":
            continue
        for site in descriptor.call_sites:
            assert site.declarable_params == frozenset(), f"{name}:{site.id}"


def test_a_declared_parameter_without_call_sites_applies_to_every_site() -> None:
    from idside.providers import ProviderDescriptor

    raw = json.loads(json.dumps(_raw_gemini()))
    raw["enforcement"]["retention.conversation"]["params"][0].pop("call_sites")
    descriptor = ProviderDescriptor.from_dict(raw)
    assert all(s.declarable_params == {"store"} for s in descriptor.call_sites)


def test_a_declared_parameter_applies_only_to_the_sites_it_names() -> None:
    from idside.providers import ProviderDescriptor

    raw = json.loads(json.dumps(_raw_gemini()))
    param = raw["enforcement"]["retention.conversation"]["params"][0]
    param["call_sites"] = ["models.generate_content"]
    descriptor = ProviderDescriptor.from_dict(raw)
    by_id = {s.id: s.declarable_params for s in descriptor.call_sites}
    assert by_id == {
        "models.generate_content": {"store"},
        "models.generate_content_stream": frozenset(),
    }


def test_a_parameter_forced_on_every_client_is_not_one_to_declare() -> None:
    from idside.providers import ProviderDescriptor

    raw = json.loads(json.dumps(_raw_gemini()))
    raw["enforcement"]["retention.conversation"]["params"][0].pop("requires")
    descriptor = ProviderDescriptor.from_dict(raw)
    assert all(s.declarable_params == frozenset() for s in descriptor.call_sites)


def _raw_gemini() -> dict[str, Any]:
    from importlib import resources

    text = (resources.files("idside.providers") / "gemini.json").read_text("utf-8")
    return dict(json.loads(text))


# --- The reading: a fact about the client -----------------------------------


def test_wrap_has_no_argument_for_it() -> None:
    """Invariants 1 and 8: nothing a developer passes decides the declaration."""
    parameters = set(inspect.signature(consent.wrap).parameters)
    assert not {p for p in parameters if "declar" in p or "store" in p}


def test_a_developer_api_client_on_a_library_that_carries_store_declares_it() -> None:
    assert GeminiAdapter(_descriptor()).carriable_params(_gemini(_Wire())) == {"store"}


@pytest.mark.parametrize("flag", ["vertexai", "enterprise"])
def test_a_vertex_client_declares_nothing(flag: str) -> None:
    """Vertex AI mode refuses `store`: forced there, every call would fail."""
    if flag not in inspect.signature(genai.Client).parameters:
        pytest.skip(f"this google-genai has no `{flag}` argument")
    client = _vertex(_Wire(), flag)
    assert client.vertexai is True
    assert GeminiAdapter(_descriptor()).carriable_params(client) == frozenset()


def test_a_library_without_the_field_declares_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An older google-genai refuses a config naming `store` before sending."""
    monkeypatch.setattr(gemini, "_config_fields", lambda: frozenset({"seed"}))
    adapter = GeminiAdapter(_descriptor())
    assert adapter.carriable_params(_gemini(_Wire())) == frozenset()


class _Raising:
    @property
    def vertexai(self) -> bool:
        raise RuntimeError("unreadable")


@pytest.mark.parametrize(
    "client",
    [
        SimpleNamespace(),  # says nothing about its mode
        SimpleNamespace(vertexai=None),
        SimpleNamespace(vertexai=0),
        SimpleNamespace(vertexai="false"),
        SimpleNamespace(vertexai=True),
        _Raising(),
    ],
    ids=["absent", "none", "zero", "string", "true", "raises"],
)
def test_a_mode_that_is_not_plainly_the_developer_api_declares_nothing(
    client: Any,
) -> None:
    assert GeminiAdapter(_descriptor()).carriable_params(client) == frozenset()


def test_without_google_genai_nothing_is_declared(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _missing(name: str) -> Any:
        raise ImportError(name)

    adapter = GeminiAdapter(_descriptor())  # loaded before imports are cut
    gemini._config_fields.cache_clear()
    monkeypatch.setattr(gemini.importlib, "import_module", _missing)
    try:
        assert gemini._config_fields() == frozenset()
        assert adapter.carriable_params(SimpleNamespace(vertexai=False)) == frozenset()
    finally:
        gemini._config_fields.cache_clear()


def test_a_config_model_without_fields_declares_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    gemini._config_fields.cache_clear()
    fake = SimpleNamespace(GenerateContentConfig=SimpleNamespace(model_fields=None))
    monkeypatch.setattr(gemini.importlib, "import_module", lambda name: fake)
    try:
        assert gemini._config_fields() == frozenset()
    finally:
        gemini._config_fields.cache_clear()


def test_the_generic_engine_declares_nothing() -> None:
    adapter = ProviderAdapter(load_descriptors()["openai"])
    assert adapter.carriable_params(_gemini(_Wire())) == frozenset()


def test_what_is_declared_is_what_the_installed_library_sends() -> None:
    """Tripwire: when the SDK declares `store`, the library carries it to the wire.

    Run against the installed google-genai, with no SDK in the way: a library
    that kept the field in its model but stopped sending it would make every
    declaration a false one.
    """
    wire = _Wire()
    client = _gemini(wire)
    carried = GeminiAdapter(_descriptor()).carriable_params(client)
    assert carried == {"store"}
    for name in carried:
        client.models.generate_content(
            model="gemini-2.5-flash", contents="hi", config={name: False}
        )
        assert wire.body()[name] is False


# --- The authorize request ---------------------------------------------------


def _expected_body(**extra: Any) -> dict[str, Any]:
    return {
        "provider": "gemini",
        "model": "gemini-2.5-flash",
        "request_hash": extra.pop("request_hash"),
        "credential_postures": [],
        **extra,
    }


def _hash(**kwargs: Any) -> str:
    return str(
        GeminiAdapter(_descriptor()).extract_request_metadata(**kwargs)["request_hash"]
    )


@pytest.mark.parametrize(
    ("method", "call_site"),
    [
        ("generate_content", "models.generate_content"),
        ("generate_content_stream", "models.generate_content_stream"),
    ],
)
def test_a_client_that_can_carry_store_declares_it(method: str, call_site: str) -> None:
    cloud, wire = _Cloud(), _Wire()
    client = consent.wrap(_gemini(wire), consent_client=cloud.client())

    result = getattr(client.models, method)(
        model="gemini-2.5-flash", contents="hi", user_id="usr_marie_456"
    )
    if method.endswith("_stream"):
        _drain(result)

    assert cloud.bodies == [
        _expected_body(
            user_id="usr_marie_456",
            call_site=call_site,
            request_hash=_hash(model="gemini-2.5-flash", contents="hi"),
            declared_params=["store"],
        )
    ]
    assert "store" not in wire.body()  # nothing forced, nothing added


def test_a_vertex_client_sends_the_body_it_always_sent() -> None:
    cloud, wire = _Cloud(), _Wire()
    client = consent.wrap(_vertex(wire), consent_client=cloud.client())

    client.models.generate_content(
        model="gemini-2.5-flash", contents="hi", user_id="usr_marie_456"
    )

    assert cloud.bodies == [
        _expected_body(
            user_id="usr_marie_456",
            call_site="models.generate_content",
            request_hash=_hash(model="gemini-2.5-flash", contents="hi"),
        )
    ]


def test_a_library_that_cannot_carry_store_sends_the_body_it_always_sent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(gemini, "_config_fields", lambda: frozenset({"seed"}))
    cloud, wire = _Cloud(), _Wire()
    client = consent.wrap(_gemini(wire), consent_client=cloud.client())

    client.models.generate_content(model="gemini-2.5-flash", contents="hi")

    assert cloud.bodies == [
        _expected_body(
            call_site="models.generate_content",
            request_hash=_hash(model="gemini-2.5-flash", contents="hi"),
        )
    ]


def test_an_openai_call_sends_the_body_it_always_sent() -> None:
    """Non-regression: no provider but Gemini has anything to declare."""
    cloud = _Cloud(forced={"store": False})
    sent: list[dict[str, Any]] = []

    class _Completions:
        def create(self, **kwargs: Any) -> dict[str, Any]:
            sent.append(kwargs)
            return {"id": "chatcmpl_1"}

    client = consent.wrap(
        SimpleNamespace(chat=SimpleNamespace(completions=_Completions())),
        adapter=ProviderAdapter(load_descriptors()["openai"]),
        consent_client=cloud.client(),
    )
    client.chat.completions.create(
        model="gpt-4o-mini", messages=[], user_id="usr_marie_456"
    )

    assert cloud.bodies == [
        {
            "user_id": "usr_marie_456",
            "provider": "openai",
            "model": "gpt-4o-mini",
            "request_hash": cloud.bodies[0]["request_hash"],
            "credential_postures": [],
            "call_site": "chat.completions.create",
        }
    ]
    # A parameter with no `requires` is forced on every client, as before.
    assert sent[0]["store"] is False


def test_a_routed_vertex_client_withdraws_the_declaration() -> None:
    """The posture is named after the declaration: every client must carry it."""
    cloud, wire = _Cloud(), _Wire()
    client = consent.wrap(
        _gemini(wire),
        consent_client=cloud.client(),
        credentials={"billed": _vertex(_Wire())},
    )

    client.models.generate_content(model="gemini-2.5-flash", contents="hi")

    assert "declared_params" not in cloud.bodies[0]


def test_routed_developer_api_clients_keep_the_declaration() -> None:
    cloud, wire = _Cloud(), _Wire()
    client = consent.wrap(
        _gemini(wire),
        consent_client=cloud.client(),
        credentials={"billed": _gemini(_Wire())},
    )

    client.models.generate_content(model="gemini-2.5-flash", contents="hi")

    assert cloud.bodies[0]["declared_params"] == ["store"]


def test_a_consent_client_that_cannot_hear_a_declaration_is_not_given_one() -> None:
    """A stand-in written before the field existed keeps working, declaring nothing."""
    asked: list[dict[str, Any]] = []

    class _Fixed:
        def authorize(
            self,
            *,
            provider: str,
            model: str,
            request_hash: str,
            user_id: str | None = None,
            ubt: str | None = None,
            call_site: str | None = None,
            credential_postures: Any = (),
        ) -> ConsentDecision:
            asked.append({"provider": provider, "call_site": call_site})
            return ConsentDecision(
                consent_state={},
                params_forced={},
                act_token="act.jwt.token",
                source="default_policy",
                legal_basis="legitimate_interest",
                binding="api_key",
            )

    wire = _Wire()
    client = consent.wrap(_gemini(wire), consent_client=_Fixed())
    client.models.generate_content(model="gemini-2.5-flash", contents="hi")

    assert asked == [{"provider": "gemini", "call_site": "models.generate_content"}]
    assert len(wire.requests) == 1


def test_a_consent_client_with_an_unreadable_signature_is_not_given_one() -> None:
    from idside.consent import _hears_declarations

    assert _hears_declarations(int) is False  # no signature to read
    assert _hears_declarations(len) is False
    assert _hears_declarations(lambda **kwargs: None) is True
    assert _hears_declarations(lambda *, declared_params=(): None) is True
    assert _hears_declarations(lambda *, call_site=None: None) is False


# --- Applying a forced `store: false` ---------------------------------------


def _typed(**fields: Any) -> Any:
    return genai_types.GenerateContentConfig(**fields)


@pytest.mark.parametrize("method", ["generate_content", "generate_content_stream"])
@pytest.mark.parametrize("shape", ["absent", "dict", "typed"])
def test_a_forced_store_false_leaves_on_the_wire(method: str, shape: str) -> None:
    """The caller's `store: true` is hashed as written, then overwritten."""
    cloud, wire = _Cloud(forced={"store": False}), _Wire()
    client = consent.wrap(_gemini(wire), consent_client=cloud.client())
    shapes: dict[str, Any] = {
        "absent": None,
        "dict": {"store": True},
        "typed": _typed(store=True),
    }
    config = shapes[shape]
    kwargs: dict[str, Any] = {"model": "gemini-2.5-flash", "contents": "hi"}
    if config is not None:
        kwargs["config"] = config

    result = getattr(client.models, method)(**kwargs)
    if method.endswith("_stream"):
        _drain(result)

    assert wire.body()["store"] is False
    assert cloud.bodies[0]["request_hash"] == _hash(**kwargs)
    if shape == "dict":
        assert config == {"store": True}  # the caller's object is untouched
    if shape == "typed":
        assert config.store is True


# --- Refusing a forced parameter the call did not declare -------------------


def test_a_forced_store_on_a_client_that_did_not_declare_it_stops_the_call(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Before: a pydantic error in the library (Python), the field dropped (Node)."""
    cloud, wire = _Cloud(forced={"store": False}), _Wire()
    client = consent.wrap(_vertex(wire), consent_client=cloud.client())

    with (
        caplog.at_level(logging.DEBUG, logger="idside"),
        pytest.raises(ConsentTokenError) as caught,
    ):
        client.models.generate_content(
            model="gemini-2.5-flash", contents="hi", user_id="usr_marie_456"
        )

    assert wire.requests == [], "the provider was called"
    assert len(cloud.bodies) == 1
    message = str(caught.value)
    assert "'store'" in message
    assert "did not declare" in message
    assert "The AI call was not made" in message
    assert "usr_marie_456" not in message
    assert "act.jwt.token" not in message
    refused = [r.getMessage() for r in caplog.records if "refused" in r.getMessage()]
    assert refused and "error=ConsentTokenError" in refused[-1]


def test_a_forced_name_the_descriptor_does_not_mark_still_lands() -> None:
    """Only names marked `requires: declared` are held to the declaration."""
    cloud, wire = _Cloud(forced={"seed": 7}), _Wire()
    client = consent.wrap(_vertex(wire), consent_client=cloud.client())

    client.models.generate_content(model="gemini-2.5-flash", contents="hi")

    assert wire.body()["generationConfig"]["seed"] == 7


def test_the_payload_carries_a_declaration_sorted_and_an_empty_one_not_at_all() -> None:
    from idside._transport import _authorize_payload

    def payload(declared: tuple[str, ...]) -> dict[str, Any]:
        return _authorize_payload(
            provider="gemini",
            model="gemini-2.5-flash",
            request_hash="sha256:00",
            user_id=None,
            ubt=None,
            call_site=None,
            credential_postures=(),
            declared_params=declared,
        )

    assert "declared_params" not in payload(())
    assert payload(("zeta", "alpha"))["declared_params"] == ["alpha", "zeta"]


@pytest.mark.parametrize("provider", ["openai", "anthropic", "mistral", "deepseek"])
def test_every_other_provider_sends_the_body_it_always_sent(provider: str) -> None:
    """Non-regression on each descriptor: nothing to declare, nothing added."""
    descriptor = load_descriptors()[provider]
    site = descriptor.call_sites[0]
    sent: list[dict[str, Any]] = []

    def _create(**kwargs: Any) -> dict[str, Any]:
        sent.append(kwargs)
        return {"id": "resp_1"}

    client: Any = SimpleNamespace(**{site.path[-1]: _create})
    for part in reversed(site.path[:-1]):
        client = SimpleNamespace(**{part: client})
    cloud = _Cloud()
    wrapped = consent.wrap(
        client, adapter=ProviderAdapter(descriptor), consent_client=cloud.client()
    )
    target = wrapped
    for part in site.path:
        target = getattr(target, part)
    target(model="model-x", messages=[], user_id="usr_marie_456")

    assert cloud.bodies == [
        {
            "user_id": "usr_marie_456",
            "provider": provider,
            "model": "model-x",
            "request_hash": cloud.bodies[0]["request_hash"],
            "credential_postures": [],
            "call_site": site.id,
        }
    ]
    assert len(sent) == 1
