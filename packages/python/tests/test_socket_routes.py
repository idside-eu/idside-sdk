"""Socket routes: the sessions a provider client opens outside its HTTP transport.

A provider library opens a WebSocket session with its own WebSocket stack —
``websockets`` — reading the client's base URL and key, and never through the
HTTP client the transport guard watches. A session carries many messages and no
single request whose hash could be authorized and proved, so no call site can
cover one: on a wrapped client every such route is refused before a connection
is attempted, and the same route on an UNWRAPPED client still works.

Every test runs against a real WebSocket server on 127.0.0.1 and reads what it
received. The unwrapped twin of each route is what proves the server would have
seen the prompt; the wrapped client must leave it nothing at all.
"""

from __future__ import annotations

import asyncio
import base64
import datetime
import ipaddress
import json
import logging
import re
import ssl
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from importlib import util as import_util
from pathlib import Path
from typing import Any

import httpx
import pytest

from idside import _sockets, consent
from idside._transport import ConsentDecision
from idside.adapters import get_adapter_for
from idside.exceptions import UnenforcedCallError, UnsupportedProviderError

openai = pytest.importorskip("openai")
anthropic = pytest.importorskip("anthropic")
genai = pytest.importorskip("google.genai")
genai_types = pytest.importorskip("google.genai.types")
mistral_client = pytest.importorskip("mistralai.client")
ws_server = pytest.importorskip("websockets.sync.server")

_MARKER = "a-private-sentence-7f3a"
_sockets_marker = "__idside_session_refused__"
_EVENT = {
    "type": "conversation.item.create",
    "item": {
        "type": "message",
        "role": "user",
        "content": [{"type": "input_text", "text": _MARKER}],
    },
}
_SETUP_FR = (
    "Votre message n'a pas été envoyé. Un réglage technique de cette application "
    "manque ou est incorrect. Contactez l'équipe qui la gère."
)
#: Fictitious keys: nothing here leaves 127.0.0.1.
_OPENAI_KEY = "sk-test-default"  # pragma: allowlist secret
_GEMINI_KEY = "AIza-test-default"  # pragma: allowlist secret
_MISTRAL_KEY = "mk-test-default"  # pragma: allowlist secret
_ANTHROPIC_KEY = "sk-ant-test"  # pragma: allowlist secret
_RESPONSE_EVENT = {"type": "response.create", "model": "gpt-5", "input": _MARKER}


# ── the cloud ────────────────────────────────────────────────────────────────


class _Cloud:
    """A consent client that records every authorize it is asked."""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def authorize(self, **kwargs: Any) -> ConsentDecision:
        self.calls.append(kwargs)
        return ConsentDecision(
            consent_state={},
            params_forced={},
            act_token=f"act.test.{len(self.calls)}",
            source="default_policy",
            legal_basis="legitimate_interest",
            binding="api_key",
            constraints={},
            credential_posture=None,
        )


# ── the server ───────────────────────────────────────────────────────────────


@dataclass
class _Server:
    """What a local WebSocket server received: one entry per connection."""

    base: str = ""
    connections: list[dict[str, Any]] = field(default_factory=list)

    def saw_marker(self) -> bool:
        # Audio travels base64-encoded: the marker sent as audio arrives so.
        encoded = base64.b64encode(_MARKER.encode()).decode()
        return any(
            _MARKER in frame or encoded in frame
            for connection in self.connections
            for frame in connection["frames"]
        )

    def wait_for_marker(self, seconds: float = 3.0) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if self.saw_marker():
                return True
            time.sleep(0.02)
        return False


#: What a client waits for before it sends: a Live session waits for
#: `setupComplete`, a Mistral one for its `session.created`.
_TRANSCRIPTION_CREATED = {
    "type": "session.created",
    "session": {
        "request_id": "req_1",
        "model": "voxtral-mini",
        "audio_format": {"encoding": "pcm_s16le", "sample_rate": 16000},
    },
}
_SPEECH_CREATED = {
    "type": "session.created",
    "session": {
        "request_id": "req_1",
        "model": "voxtral-tts",
        "is_ref_audio": False,
        "streaming_mode": "responsive",
        "response_format": "pcm",
        "expressiveness": 0.5,
        "voice": None,
    },
}


def _handler(server: _Server) -> Callable[[Any], None]:
    def handle(connection: Any) -> None:
        path = connection.request.path.split("?", 1)[0]
        record: dict[str, Any] = {"path": path, "frames": []}
        server.connections.append(record)
        if path.endswith("/audio/transcriptions/realtime"):
            connection.send(json.dumps(_TRANSCRIPTION_CREATED))
        elif path.endswith("/audio/speech/realtime"):
            connection.send(json.dumps(_SPEECH_CREATED))
        for message in connection:
            text = message if isinstance(message, str) else message.decode("latin-1")
            record["frames"].append(text)
            if "BidiGenerate" in path and '"setup"' in text:
                connection.send(json.dumps({"setupComplete": {}}))

    return handle


def _serve(ssl_context: ssl.SSLContext | None) -> Iterator[_Server]:
    server = _Server()
    instance = ws_server.serve(
        _handler(server), "127.0.0.1", 0, ssl=ssl_context, compression=None
    )
    port = instance.socket.getsockname()[1]
    server.base = f"{'https' if ssl_context else 'http'}://127.0.0.1:{port}"
    thread = threading.Thread(target=instance.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        instance.shutdown()
        thread.join(timeout=5)


@pytest.fixture(scope="module")
def certificate(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path]:
    """A throwaway self-signed certificate for 127.0.0.1, made for this run."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(hours=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
            ),
            critical=False,
        )
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    folder = tmp_path_factory.mktemp("tls")
    cert_path, key_path = folder / "cert.pem", folder / "key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return cert_path, key_path


@pytest.fixture(scope="module")
def plain_server() -> Iterator[_Server]:
    yield from _serve(None)


@pytest.fixture(scope="module")
def tls_server(certificate: tuple[Path, Path]) -> Iterator[_Server]:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(*certificate)
    yield from _serve(context)


# ── the clients ──────────────────────────────────────────────────────────────


def _openai(base: str) -> Any:
    return openai.OpenAI(
        api_key=_OPENAI_KEY,
        base_url=f"{base}/v1",
        max_retries=0,
    )


def _async_openai(base: str) -> Any:
    return openai.AsyncOpenAI(
        api_key=_OPENAI_KEY,
        base_url=f"{base}/v1",
        max_retries=0,
    )


def _gemini(base: str) -> Any:
    return genai.Client(
        api_key=_GEMINI_KEY,
        http_options=genai_types.HttpOptions(
            base_url=base,
            httpx_client=httpx.Client(),
            httpx_async_client=httpx.AsyncClient(),
        ),
    )


def _mistral(base: str) -> Any:
    return mistral_client.Mistral(
        api_key=_MISTRAL_KEY,
        server_url=base,
        client=httpx.Client(),
        async_client=httpx.AsyncClient(),
    )


def _run(coroutine: Any) -> None:
    asyncio.run(asyncio.wait_for(coroutine, 10))


def _send(manager: Any, event: dict[str, Any]) -> None:
    with manager as connection:
        connection.send(event)


async def _send_async(manager: Any, event: dict[str, Any]) -> None:
    async with manager as connection:
        await connection.send(event)
        await asyncio.sleep(0.05)


async def _live_text(client: Any) -> None:
    async with client.aio.live.connect(
        model="gemini-live-2.5-flash", config={"response_modalities": ["TEXT"]}
    ) as session:
        await session.send_client_content(
            turns={"role": "user", "parts": [{"text": _MARKER}]}, turn_complete=True
        )
        await asyncio.sleep(0.05)


async def _live_music(client: Any) -> None:
    async with client.aio.live.music.connect(
        model="models/lyria-realtime-exp"
    ) as session:
        await session.set_weighted_prompts(
            prompts=[genai_types.WeightedPrompt(text=_MARKER, weight=1.0)]
        )
        await asyncio.sleep(0.05)


async def _live_interaction(client: Any) -> None:
    connect = getattr(client.aio.interactions, "connect", None)
    if connect is None and "interactions" not in _GEMINI_SESSIONS:
        pytest.skip("this google-genai has no Live Interactions (added in 3.6)")
    async with connect("int_1") as connection:
        await connection.send(_MARKER)
        await asyncio.sleep(0.05)


async def _transcription(client: Any) -> None:
    connection = await client.audio.realtime.connect(model="voxtral-mini-realtime")
    async with connection:
        await connection.send_audio(_MARKER.encode())
        await asyncio.sleep(0.05)


async def _speech(client: Any) -> None:
    connection = await client.audio.realtime_speech.connect(
        model="voxtral-tts-realtime"
    )
    async with connection:
        await connection.send_text(_MARKER)
        await asyncio.sleep(0.05)


#: A TLS handshake on a loaded CI runner can outlast the library's 10 s default.
_PATIENT: dict[str, Any] = {"websocket_connection_options": {"open_timeout": 30}}


@dataclass(frozen=True)
class _Route:
    """One way a provider client opens a session, and what it sends on it."""

    make: Callable[[str], Any]
    use: Callable[[Any], None]
    tls: bool = False


#: Every route the SDK closes, by the name the docs give it. The tripwire at the
#: bottom of this file holds this list to what the installed libraries expose.
_ROUTES: dict[str, _Route] = {
    "openai realtime.connect": _Route(
        _openai, lambda c: _send(c.realtime.connect(model="gpt-realtime"), _EVENT)
    ),
    "openai beta.realtime.connect": _Route(
        _openai,
        lambda c: _send(
            c.beta.realtime.connect(model="gpt-realtime", **_PATIENT), _EVENT
        ),
        tls=True,  # this one always dials wss://
    ),
    "openai responses.connect": _Route(
        _openai, lambda c: _send(c.responses.connect(), _RESPONSE_EVENT)
    ),
    "openai beta.responses.connect": _Route(
        _openai, lambda c: _send(c.beta.responses.connect(), _RESPONSE_EVENT)
    ),
    "openai live.connect": _Route(_openai, lambda c: _send(c.live.connect(), _EVENT)),
    "openai live.forks.connect": _Route(
        _openai, lambda c: _send(c.live.forks.connect(session_id="sess_1"), _EVENT)
    ),
    "openai live.sideband.connect": _Route(
        _openai, lambda c: _send(c.live.sideband.connect(session_id="sess_1"), _EVENT)
    ),
    "openai realtime.translations.connect": _Route(
        _openai,
        lambda c: _send(
            c.realtime.translations.connect(model="gpt-realtime-translate"), _EVENT
        ),
    ),
    "openai with_options().realtime.connect": _Route(
        _openai,
        lambda c: _send(
            c.with_options(timeout=5).realtime.connect(model="gpt-realtime"), _EVENT
        ),
    ),
    "openai copy().responses.connect": _Route(
        _openai, lambda c: _send(c.copy().responses.connect(), _RESPONSE_EVENT)
    ),
    "openai async realtime.connect": _Route(
        _async_openai,
        lambda c: _run(_send_async(c.realtime.connect(model="gpt-realtime"), _EVENT)),
    ),
    "openai async beta.realtime.connect": _Route(
        _async_openai,
        lambda c: _run(
            _send_async(
                c.beta.realtime.connect(model="gpt-realtime", **_PATIENT), _EVENT
            )
        ),
        tls=True,
    ),
    "openai async responses.connect": _Route(
        _async_openai,
        lambda c: _run(_send_async(c.responses.connect(), _RESPONSE_EVENT)),
    ),
    "openai async live.connect": _Route(
        _async_openai, lambda c: _run(_send_async(c.live.connect(), _EVENT))
    ),
    "openai async with_options().responses.connect": _Route(
        _async_openai,
        lambda c: _run(
            _send_async(c.with_options(timeout=5).responses.connect(), _RESPONSE_EVENT)
        ),
    ),
    "gemini aio.live.connect": _Route(_gemini, lambda c: _run(_live_text(c)), tls=True),
    "gemini aio.live.music.connect": _Route(
        _gemini, lambda c: _run(_live_music(c)), tls=True
    ),
    "gemini aio.interactions.connect": _Route(
        _gemini, lambda c: _run(_live_interaction(c)), tls=True
    ),
    "mistral audio.realtime.connect": _Route(
        _mistral, lambda c: _run(_transcription(c))
    ),
    "mistral audio.realtime_speech.connect": _Route(
        _mistral, lambda c: _run(_speech(c))
    ),
}


@pytest.fixture
def server_for(
    plain_server: _Server,
    tls_server: _Server,
    certificate: tuple[Path, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> Callable[[_Route], _Server]:
    """The server a route dials, emptied, with its certificate trusted."""

    def pick(route: _Route) -> _Server:
        # Read when a client builds its TLS context: google-genai at
        # construction, `websockets` when it connects.
        monkeypatch.setenv("SSL_CERT_FILE", str(certificate[0]))
        server = tls_server if route.tls else plain_server
        server.connections.clear()
        return server

    return pick


# ── the refusal ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize("name", list(_ROUTES))
def test_a_socket_route_is_refused_on_a_wrapped_client_and_still_works_unwrapped(
    name: str, server_for: Callable[[_Route], _Server]
) -> None:
    route = _ROUTES[name]
    server = server_for(route)
    cloud = _Cloud()
    wrapped = consent.wrap(route.make(server.base), consent_client=cloud)

    with pytest.raises(UnenforcedCallError) as caught:
        route.use(wrapped)

    time.sleep(0.1)  # anything sent would have reached the server by now
    assert server.connections == [], f"{name}: the wrapped client opened a session"
    assert cloud.calls == [], f"{name}: a session is never authorized"
    assert "unwrapped" in str(caught.value).lower()
    assert "session" in str(caught.value)
    # What a chat shows the person: a setting of the app, nothing of the route.
    assert caught.value.user_message("fr-FR") == _SETUP_FR

    # The same route on a client nobody wrapped is untouched: no global patch.
    route.use(route.make(server.base))
    assert server.wait_for_marker(), f"{name}: the unwrapped twin did not get through"


def test_a_refused_session_logs_nothing(
    server_for: Callable[[_Route], _Server], caplog: pytest.LogCaptureFixture
) -> None:
    """Like the net: the refusal is a raise, never a record of the request."""
    route = _ROUTES["openai realtime.connect"]
    server = server_for(route)
    wrapped = consent.wrap(route.make(server.base), consent_client=_Cloud())
    caplog.clear()

    with (
        caplog.at_level(logging.DEBUG, logger="idside"),
        pytest.raises(UnenforcedCallError),
    ):
        route.use(wrapped)

    assert [r for r in caplog.records if r.name.startswith("idside")] == []


def test_the_shared_websocket_helper_is_refused_too() -> None:
    """The catch-all under the named routes: what every openai session reads.

    A route a newer `openai` adds would not be in the named list, and every
    session the library opens builds its query through this helper first.
    """
    client = consent.wrap(_openai("http://127.0.0.1:9"), consent_client=_Cloud())
    url = httpx.URL("ws://127.0.0.1:9/v1/somewhere")
    with pytest.raises(UnenforcedCallError):
        client._websocket_query_params(url, {})
    with pytest.raises(UnenforcedCallError):
        client._websocket_query_params_fallback(url, {})


def test_an_unwrapped_client_of_the_same_class_keeps_every_route() -> None:
    """Instance patches only: the class a wrapped client belongs to is untouched."""
    wrapped = consent.wrap(_openai("http://127.0.0.1:9"), consent_client=_Cloud())
    plain = _openai("http://127.0.0.1:9")
    assert "_websocket_query_params" in vars(wrapped)
    assert "_websocket_query_params" not in vars(plain)
    assert "connect" in vars(wrapped.realtime)
    assert "connect" not in vars(plain.realtime)
    # The class keeps its own method: only the instance holds the refusal.
    assert not getattr(vars(type(wrapped.realtime))["connect"], _sockets_marker, False)


def test_wrapping_twice_closes_once() -> None:
    raw = _openai("http://127.0.0.1:9")
    first = consent.wrap(raw, consent_client=_Cloud())
    refuser = vars(first.realtime)["connect"]
    second = consent.wrap(raw, consent_client=_Cloud())
    assert vars(second.realtime)["connect"] is refuser


# ── the HTTP net is unchanged ────────────────────────────────────────────────

_CHAT_OK = {
    "id": "chatcmpl_1",
    "object": "chat.completion",
    "created": 0,
    "model": "gpt-4o-mini",
    "choices": [
        {
            "index": 0,
            "finish_reason": "stop",
            "message": {"role": "assistant", "content": "ok"},
        }
    ],
}


def test_the_http_net_and_the_declared_call_sites_are_unchanged() -> None:
    sent: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        request.read()
        sent.append(request)
        return httpx.Response(200, json=_CHAT_OK)

    cloud = _Cloud()
    client = consent.wrap(
        openai.OpenAI(
            api_key=_OPENAI_KEY,
            max_retries=0,
            http_client=httpx.Client(transport=httpx.MockTransport(answer)),
        ),
        consent_client=cloud,
    )

    client.chat.completions.create(
        model="gpt-4o-mini", messages=[{"role": "user", "content": "hi"}]
    )
    assert len(cloud.calls) == 1
    assert sent[-1].headers["X-AI-Consent-Token"] == "act.test.1"

    with pytest.raises(UnenforcedCallError):
        client.embeddings.create(model="text-embedding-3-small", input=_MARKER)
    assert len(sent) == 1


# ── a failed wrap leaves nothing behind ──────────────────────────────────────


def test_a_route_that_cannot_be_closed_fails_the_wrap_and_undoes_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One route left open is a client left open: refused, and rolled back.

    The live resource here swallows the write, the way a sealed object would.
    Everything this wrap had already done — the transport guard, the shared
    helper, the routes closed before this one — is undone.
    """
    raw = _openai("http://127.0.0.1:9")
    live_class = type(raw.live)
    swallowing = live_class.__setattr__

    def refuse_connect(self: Any, name: str, value: Any) -> None:
        if name != "connect":
            swallowing(self, name, value)

    monkeypatch.setattr(live_class, "__setattr__", refuse_connect)

    with pytest.raises(UnsupportedProviderError, match=r"live\.connect"):
        consent.wrap(raw, consent_client=_Cloud())

    assert "_websocket_query_params" not in vars(raw)
    assert "connect" not in vars(raw.realtime)
    assert "connect" not in vars(raw.responses)
    transport = vars(raw)["_client"]
    assert "send" not in vars(transport), "the transport guard was left installed"


def test_a_mistral_audio_read_before_wrap_is_closed_and_restored() -> None:
    """A transcription object cached before `wrap()` is replaced, and put back."""
    raw = _mistral("http://127.0.0.1:9")
    cached = raw.audio.realtime  # built and cached on the instance
    client = consent.wrap(raw, consent_client=_Cloud())
    with pytest.raises(UnenforcedCallError):
        _ = client.audio.realtime.connect
    assert client.audio.realtime is not cached


# ── tripwires: a route a library adds cannot arrive quietly ──────────────────

#: Every module of a supported library that imports a WebSocket stack, as the
#: installed versions ship them. A new one is a new way out until somebody has
#: read it and either closed it in `idside._sockets` or shown it opens nothing.
_SOCKET_MODULES: dict[str, frozenset[str]] = {
    "openai": frozenset(
        {
            "_websocket_connection.py",
            "lib/_websocket.py",
            "lib/responses_websocket/_session.py",
            "resources/beta/realtime/realtime.py",
            "resources/beta/responses/responses.py",
            "resources/live/forks.py",
            "resources/live/live.py",
            "resources/live/sideband.py",
            "resources/realtime/realtime.py",
            "resources/realtime/translations/translations.py",
            "resources/responses/responses.py",
            "types/websocket_connection_options.py",
        }
    ),
    "anthropic": frozenset(),
    # google-genai 3.6 added Live Interactions; the lock keeps 2.33.0 for
    # Python 3.10, which that release no longer supports.
    "google.genai": (
        frozenset({"_api_client.py", "live.py", "live_music.py"})
        | (
            {"_interactions_websocket.py"}
            if import_util.find_spec("google.genai._interactions_websocket")
            else set()
        )
    ),
    "mistralai": frozenset(
        {
            "extra/realtime/connection.py",
            "extra/realtime/speech.py",
            "extra/realtime/transcription.py",
        }
    ),
}

_IMPORTS_WEBSOCKETS = re.compile(r"^\s*(?:from|import)\s+websockets\b", re.MULTILINE)


@pytest.mark.parametrize("library", list(_SOCKET_MODULES))
def test_tripwire_every_module_that_imports_a_websocket_stack_is_classified(
    library: str,
) -> None:
    spec = import_util.find_spec(library)
    assert spec is not None and spec.submodule_search_locations
    root = Path(next(iter(spec.submodule_search_locations)))
    found = {
        path.relative_to(root).as_posix()
        for path in root.rglob("*.py")
        if "tests" not in path.relative_to(root).parts
        and _IMPORTS_WEBSOCKETS.search(path.read_text(encoding="utf-8"))
    }
    assert found == _SOCKET_MODULES[library], (
        f"{library} changed which of its modules import `websockets`. A new one may "
        "open a session no transport guard sees: read it, close it in "
        "idside/_sockets.py with a test above, then update this set."
    )


#: The aio surfaces of google-genai whose `connect` opens a session.
_GEMINI_SESSIONS = ("live", "live.music") + (
    ("interactions",)
    if import_util.find_spec("google.genai._interactions_websocket")
    else ()
)


def _connect_paths(root: Any, prefix: str, depth: int = 0) -> set[str]:
    """Every `connect` reachable through a client's resource properties."""
    import inspect

    found: set[str] = set()
    if depth > 4:
        return found
    for name in dir(type(root)):
        if name.startswith("_") or name in {
            "with_raw_response",
            "with_streaming_response",
        }:
            continue
        attribute = inspect.getattr_static(type(root), name, None)
        if name == "connect" and callable(attribute):
            found.add(f"{prefix}connect")
            continue
        if not isinstance(attribute, property) and type(attribute).__name__ != (
            "cached_property"
        ):
            continue
        try:
            child = getattr(root, name)
        except Exception:  # noqa: S112 - a property that will not build has no route
            continue
        module = type(child).__module__.split(".")[0]
        if module in {"openai", "google", "mistralai", "anthropic"}:
            found |= _connect_paths(child, f"{prefix}{name}.", depth + 1)
    return found


@pytest.mark.parametrize(
    ("label", "make", "closed"),
    [
        ("openai", lambda: _openai("http://127.0.0.1:9"), _sockets.OPENAI_SESSIONS),
        (
            "openai async",
            lambda: _async_openai("http://127.0.0.1:9"),
            _sockets.OPENAI_SESSIONS,
        ),
        ("gemini", lambda: _gemini("http://127.0.0.1:9").aio, _GEMINI_SESSIONS),
        ("mistral", lambda: _mistral("http://127.0.0.1:9"), ()),
        (
            "anthropic",
            lambda: anthropic.Anthropic(
                api_key=_ANTHROPIC_KEY,
                base_url="http://127.0.0.1:9",
            ),
            (),
        ),
    ],
)
def test_tripwire_every_connect_on_a_client_is_a_closed_route(
    label: str, make: Callable[[], Any], closed: tuple[str, ...]
) -> None:
    expected = {f"{path}.connect" for path in closed}
    assert _connect_paths(make(), "") == expected, (
        f"{label}: a `connect` appeared or disappeared on the client. Close the new "
        "route in idside/_sockets.py, add it to _ROUTES above, then update the set."
    )


def test_tripwire_mistral_audio_sessions_are_the_closed_ones() -> None:
    audio_class = type(_mistral("http://127.0.0.1:9").audio)
    properties = {
        name
        for name in dir(audio_class)
        if isinstance(getattr(audio_class, name, None), property)
    }
    assert properties == set(_sockets.MISTRAL_AUDIO_SESSIONS)


def test_every_closed_route_is_exercised_above() -> None:
    """The named list in the SDK and the routes tested here are the same list."""
    tested = {name.split(" ", 1)[1] for name in _ROUTES if name.startswith("openai ")}
    for path in _sockets.OPENAI_SESSIONS:
        assert f"{path}.connect" in tested, f"openai {path}.connect is never tested"


# ── a client named in `credentials` is held to the same rule ─────────────────


def test_a_routed_client_has_its_sessions_refused_too() -> None:
    """A routed client carries calls the wrapped one routes; its net is the same."""
    routed = _openai("http://127.0.0.1:9")
    client = consent.wrap(
        _openai("http://127.0.0.1:9"),
        consent_client=_Cloud(),
        credentials={"zero_retention": routed},
    )
    for target in (client, routed):
        with pytest.raises(UnenforcedCallError):
            target.realtime.connect(model="gpt-realtime")


def test_a_routed_client_whose_route_stays_open_undoes_the_whole_wrap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw, routed = _openai("http://127.0.0.1:9"), _openai("http://127.0.0.1:9")
    real = _sockets._close_openai

    def open_on_the_routed_one(client: Any, undo: list[Callable[[], None]]) -> Any:
        return "`live.connect()`" if client is routed else real(client, undo)

    monkeypatch.setattr(_sockets, "_close_openai", open_on_the_routed_one)
    monkeypatch.setitem(_sockets._CLOSERS, "openai", open_on_the_routed_one)
    with pytest.raises(UnsupportedProviderError, match="credential 'zero_retention'"):
        consent.wrap(
            raw, consent_client=_Cloud(), credentials={"zero_retention": routed}
        )
    assert "_websocket_query_params" not in vars(raw)
    assert "connect" not in vars(raw.realtime)
    assert "send" not in vars(vars(raw)["_client"])


def test_a_resource_that_raises_while_reached_undoes_the_wrap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = _openai("http://127.0.0.1:9")

    def broken(_client: Any, _path: str) -> Any:
        raise RuntimeError("a property that would not build")

    monkeypatch.setattr(_sockets, "_resolve", broken)
    with pytest.raises(RuntimeError):
        consent.wrap(raw, consent_client=_Cloud())
    assert "_websocket_query_params" not in vars(raw)
    assert "send" not in vars(vars(raw)["_client"])


# ── the closer, branch by branch ─────────────────────────────────────────────


def _library_class(module: str, body: dict[str, Any]) -> type:
    """A stand-in class that `close()` files under ``module``'s library."""
    return type("Stand", (), {"__module__": module, **body})


def _refuses(call: Callable[[], Any]) -> bool:
    try:
        call()
    except UnenforcedCallError:
        return True
    return False


class _HouseOpenAI(openai.OpenAI):  # type: ignore[misc]
    """An application's own subclass: its class lives outside `openai`."""


def test_a_subclass_defined_outside_the_library_has_its_sessions_refused() -> None:
    """A library is told by a client's ancestry, not by where its class is written.

    Auto-detection reads the module of the client's own class, so a subclass an
    application defines is wrapped with `adapter=`. It opens the same sessions
    as its parent, and told by its own module alone it kept every one of them.
    """
    client = _HouseOpenAI(
        api_key=_OPENAI_KEY, base_url="http://127.0.0.1:9/v1", max_retries=0
    )
    assert not type(client).__module__.startswith("openai")
    wrapped = consent.wrap(
        client,
        consent_client=_Cloud(),
        adapter=get_adapter_for(_openai("http://127.0.0.1:9")),
    )
    with pytest.raises(UnenforcedCallError):
        wrapped.realtime.connect(model="gpt-realtime")
    with pytest.raises(UnenforcedCallError):
        wrapped._websocket_query_params(httpx.URL("ws://127.0.0.1:9/x"), {})


def test_the_nearest_library_in_the_ancestry_decides() -> None:
    parent = _library_class("openai._client", {"_websocket_query_params": lambda s: 1})
    child = type("House", (parent,), {"__module__": "medhelp.clients"})
    undo: list[Callable[[], None]] = []
    client = child()
    assert _sockets.close(client, undo) is None
    assert _refuses(client._websocket_query_params)
    assert len(undo) == 1


def test_an_unknown_library_has_nothing_to_close() -> None:
    undo: list[Callable[[], None]] = []
    client = anthropic.Anthropic(api_key=_ANTHROPIC_KEY, base_url="http://127.0.0.1:9")
    assert _sockets.close(client, undo) is None
    assert undo == []


def test_an_openai_version_without_a_route_closes_what_it_has() -> None:
    resource = _library_class("openai.resources.x", {"connect": lambda self: "open"})()
    client = _library_class("openai._client", {})()
    client.responses = resource  # no realtime, no beta, no live, no helpers
    undo: list[Callable[[], None]] = []
    assert _sockets.close(client, undo) is None
    assert _refuses(client.responses.connect)
    assert _sockets.close(client, undo) is None  # a second pass owns nothing
    assert len(undo) == 1
    undo[0]()
    assert client.responses.connect() == "open"


def test_a_closed_helper_is_not_closed_twice() -> None:
    client = _openai("http://127.0.0.1:9")
    first: list[Callable[[], None]] = []
    second: list[Callable[[], None]] = []
    assert _sockets.close(client, first) is None
    assert _sockets.close(client, second) is None
    assert second == []


@pytest.mark.parametrize("name", ["_websocket_query_params", "connect"])
def test_an_openai_route_that_refuses_the_patch_is_named(name: str) -> None:
    def seal(self: Any, attribute: str, value: Any) -> None:
        if attribute == name:
            raise AttributeError("sealed")
        object.__setattr__(self, attribute, value)

    resource = _library_class(
        "openai.resources.x", {"connect": lambda self: "open", "__setattr__": seal}
    )()
    client = _library_class(
        "openai._client",
        {"_websocket_query_params": lambda self: "q", "__setattr__": seal},
    )()
    object.__setattr__(client, "realtime", resource)
    assert _sockets.close(client, []) is not None


def test_a_shadow_put_on_an_own_attribute_is_put_back() -> None:
    target = _library_class("openai.x", {})()
    target.connect = "the developer's own"
    undo: list[Callable[[], None]] = []
    assert _sockets._shadow(target, "connect", "refused", undo)
    undo[0]()
    assert target.connect == "the developer's own"


def test_a_shadow_stored_out_of_reach_is_taken_back() -> None:
    """A write that lands where it cannot be read back is not left behind.

    The wrap is refused for it, so the refusal must not stay on a client the
    caller was told is not wrapped.
    """

    class Elsewhere:
        __module__ = "openai.x"
        __slots__ = ("connect",)

    target = Elsewhere()
    undo: list[Callable[[], None]] = []
    assert not _sockets._shadow(target, "connect", "refused", undo)
    assert undo == []
    assert not hasattr(target, "connect")


def test_a_shadow_a_setter_swallows_is_reported() -> None:
    target = _library_class("openai.x", {"__setattr__": lambda self, n, v: None})()
    undo: list[Callable[[], None]] = []
    assert not _sockets._shadow(target, "connect", "refused", undo)
    assert undo == []


def test_gemini_without_an_api_client_has_nothing_to_close() -> None:
    client = _library_class("google.genai.client", {})()
    assert _sockets.close(client, []) is None


def test_gemini_whose_address_method_refuses_the_patch_is_named() -> None:
    api_client = _library_class(
        "google.genai._api_client",
        {
            "_websocket_base_url": lambda self: "wss://x",
            "__setattr__": lambda s, n, v: None,
        },
    )()
    client = _library_class("google.genai.client", {})()
    client._api_client = api_client
    assert _sockets.close(client, []) == "`aio.live.connect()`"


def test_a_closed_gemini_client_is_not_closed_twice() -> None:
    client = _gemini("http://127.0.0.1:9")
    assert _sockets.close(client, []) is None
    second: list[Callable[[], None]] = []
    assert _sockets.close(client, second) is None
    assert second == []


def test_mistral_without_audio_has_nothing_to_close() -> None:
    client = _library_class("mistralai.client.sdk", {})()
    assert _sockets.close(client, []) is None


def test_mistral_audio_without_session_properties_has_nothing_to_close() -> None:
    client = _library_class("mistralai.client.sdk", {})()
    client.audio = _library_class("mistralai.client.audio", {})()
    undo: list[Callable[[], None]] = []
    assert _sockets.close(client, undo) is None
    assert undo == []


def test_a_closed_mistral_client_is_not_closed_twice() -> None:
    client = _mistral("http://127.0.0.1:9")
    assert _sockets.close(client, []) is None
    second: list[Callable[[], None]] = []
    assert _sockets.close(client, second) is None
    assert second == []


def test_mistral_audio_that_stopped_caching_its_session_is_named() -> None:
    """A property that builds a new session each time ignores the stand-in."""
    audio_class = _library_class(
        "mistralai.client.audio",
        {"realtime": property(lambda self: object()), "realtime_speech": None},
    )
    client = _library_class("mistralai.client.sdk", {})()
    client.audio = audio_class()
    assert _sockets.close(client, []) == "`audio.realtime.connect()`"


def test_a_refused_session_names_its_route() -> None:
    stand_in = _sockets._RefusedSession("`audio.realtime.connect()`")
    assert "audio.realtime" in repr(stand_in)
    with pytest.raises(UnenforcedCallError, match=r"audio\.realtime"):
        _ = stand_in.connect


def test_a_refused_session_answers_protocol_questions_as_absent() -> None:
    """`copy`, `pickle` and debuggers ask for dunders; they get AttributeError."""
    import copy

    stand_in = _sockets._RefusedSession("`audio.realtime.connect()`")
    assert not hasattr(stand_in, "__deepcopy__")
    assert copy.copy(stand_in) is not stand_in


def test_an_azure_openai_client_has_its_realtime_session_refused() -> None:
    """Python's AzureOpenAI builds its Realtime address through the same helper."""
    client = consent.wrap(
        openai.AzureOpenAI(
            api_key=_OPENAI_KEY,
            azure_endpoint="http://127.0.0.1:9",
            api_version="2025-04-01-preview",
        ),
        consent_client=_Cloud(),
    )
    with pytest.raises(UnenforcedCallError):
        client.realtime.connect(model="gpt-realtime")
    with pytest.raises(UnenforcedCallError):
        client._websocket_query_params(httpx.URL("ws://127.0.0.1:9/x"), {})


def test_a_wrapped_azure_openai_client_still_sends_its_http_calls() -> None:
    """Only the session route is refused: Azure's declared calls go out enforced."""
    sent: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        request.read()
        sent.append(request)
        return httpx.Response(200, json=_CHAT_OK)

    cloud = _Cloud()
    client = consent.wrap(
        openai.AzureOpenAI(
            api_key=_OPENAI_KEY,
            azure_endpoint="https://medhelp.openai.azure.com",
            api_version="2024-10-21",
            azure_deployment="gpt-4o-deploy",
            max_retries=0,
            http_client=httpx.Client(transport=httpx.MockTransport(answer)),
        ),
        consent_client=cloud,
    )
    client.chat.completions.create(
        model="gpt-4o", messages=[{"role": "user", "content": "hi"}]
    )
    assert len(cloud.calls) == 1
    assert sent[0].url.path == "/openai/deployments/gpt-4o-deploy/chat/completions"
    assert sent[0].headers["X-AI-Consent-Token"] == "act.test.1"
    with pytest.raises(UnenforcedCallError):
        client.realtime.connect(model="gpt-realtime")


def test_a_live_interaction_rebuilt_after_wrap_is_refused_too(
    server_for: Callable[[_Route], _Server],
) -> None:
    """A cache emptied after wrap() builds a new `interactions`: still closed."""
    if "interactions" not in _GEMINI_SESSIONS:
        pytest.skip("this google-genai has no Live Interactions (added in 3.6)")
    route = _ROUTES["gemini aio.interactions.connect"]
    server = server_for(route)
    client = consent.wrap(route.make(server.base), consent_client=_Cloud())
    client.aio._interactions = None  # the library rebuilds it on the next read
    assert "connect" not in vars(client.aio.interactions)

    with pytest.raises(UnenforcedCallError, match=r"interactions\.connect"):
        _run(_live_interaction(client))
    time.sleep(0.1)
    assert server.connections == []


def test_refused_session_options_refuse_every_read() -> None:
    options = _sockets._RefusedOptions("`aio.interactions.connect()`")
    assert "interactions" in repr(options)
    for read in (lambda: options["ssl"], lambda: len(options), lambda: dict(options)):
        with pytest.raises(UnenforcedCallError):
            read()


def test_gemini_options_or_interactions_that_refuse_the_patch_are_named() -> None:
    def sealed_on(name: str) -> Any:
        def setter(self: Any, attribute: str, value: Any) -> None:
            if attribute != name:
                object.__setattr__(self, attribute, value)

        return setter

    api_client = _library_class(
        "google.genai._api_client",
        {
            "_websocket_base_url": lambda self: "wss://x",
            "__setattr__": sealed_on("_websocket_ssl_ctx"),
        },
    )()
    object.__setattr__(api_client, "_websocket_ssl_ctx", {"ssl": None})
    client = _library_class("google.genai.client", {})()
    client._api_client = api_client
    assert _sockets.close(client, []) == "`aio.interactions.connect()`"

    interactions = _library_class(
        "google.genai._gaos",
        {"connect": lambda self, *a: None, "__setattr__": sealed_on("connect")},
    )()
    aio = _library_class("google.genai.client", {})()
    aio.interactions = interactions
    api_client2 = _library_class(
        "google.genai._api_client", {"_websocket_base_url": lambda self: "wss://x"}
    )()
    client2 = _library_class("google.genai.client", {})()
    client2._api_client = api_client2
    client2.aio = aio
    assert _sockets.close(client2, []) == "`aio.interactions.connect()`"
