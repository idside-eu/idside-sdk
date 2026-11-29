# Patents: https://sdk.idside.eu/patents
# This software may be covered by the patents and applications listed there.

"""Socket routes: the sessions a provider client opens outside its HTTP transport.

The transport guard sits on the client's HTTP client, and every request that
client sends passes it. A WebSocket session does not: ``openai``'s
``realtime.connect()``, ``responses.connect()`` and ``live.connect()``,
``google-genai``'s ``aio.live.connect()``, ``mistralai``'s
``audio.realtime.connect()`` each open a socket with the ``websockets`` library,
reading the client's base URL and key, and send the prompt over it. The guard
never sees one, so before this module every such session left a wrapped client
with no authorization, no ACT token and no error.

They are refused rather than wrapped. A session is many messages over one
connection, in both directions, for as long as it stays open: there is no
single request whose hash the cloud could authorize and a certificate could
name, and one token is good for one request. So a session has no call site, and
on a consent-enforced client it is not opened at all. Its traffic belongs on a
second, unwrapped client — the same answer as for any endpoint no descriptor
declares.

What is closed, and how, is NAMED per library rather than found by a generic
walk, for the reason ``_guard`` gives about evaluating properties: each route is
closed where its library reads it, on this client instance only, and a client
nobody wrapped — of the same class, in the same process — keeps every route.

- ``openai``: ``connect`` on every resource that opens a session, and the
  client's ``_websocket_query_params`` helper, which every session the library
  opens reads before it dials. The helper is the catch-all: a route a newer
  version adds under another resource still reads it.
- ``google.genai``: ``_api_client._websocket_base_url``, the one method both
  ``aio.live`` and ``aio.live.music`` read the address from before dialling.
- ``mistralai``: the two objects ``audio.realtime`` and
  ``audio.realtime_speech`` cache on first use, replaced before they are built.

Each refusal is read back: a route the patch did not take is a route left open,
and ``close()`` names it so ``wrap()`` refuses the client and undoes every patch
it made — this module's included. Like the guard, this module logs nothing and
imports nothing that does.
"""

from __future__ import annotations

import contextlib
from collections.abc import Callable, Iterator, Mapping
from typing import Any

from idside.exceptions import UnenforcedCallError

__all__ = ["MISTRAL_AUDIO_SESSIONS", "OPENAI_SESSIONS", "close"]

#: ``openai`` resources whose ``connect()`` opens a session, by attribute path.
#: ``test_socket_routes.py`` holds this to every ``connect`` the installed
#: library exposes, and fails on one that is not here.
OPENAI_SESSIONS = (
    "realtime",
    "realtime.translations",
    "beta.realtime",
    "responses",
    "beta.responses",
    "live",
    "live.forks",
    "live.sideband",
)

#: The ``openai`` client helpers every session reads before it dials, and
#: nothing that sends over HTTP reads at all.
_OPENAI_HELPERS = ("_websocket_query_params", "_websocket_query_params_fallback")

#: ``mistralai`` ``Audio`` properties that build a session object, and the
#: instance attribute each caches it under.
MISTRAL_AUDIO_SESSIONS = ("realtime", "realtime_speech")

#: Marker on a refusal, so a second ``wrap()`` neither stacks one nor owns it.
_REFUSED = "__idside_session_refused__"


def _message(route: str) -> str:
    """The refusal, written once for every route and both SDKs."""
    return (
        f"{route} opens a WebSocket session from a consent-enforced client, so it was "
        "NOT opened. A session carries many messages and has no single request ID "
        "Side could authorize and prove, so no call site can cover it, and the "
        "transport guard never sees it. Open sessions on a second, UNWRAPPED client "
        "— there is no bypass option on a wrapped one."
    )


def _refusal(route: str) -> Callable[..., Any]:
    """A callable that refuses ``route`` before anything is dialled."""

    def refused(*_args: Any, **_kwargs: Any) -> Any:
        raise UnenforcedCallError(_message(route))

    setattr(refused, _REFUSED, True)
    return refused


class _RefusedSession:
    """Stands where a session object would be cached: any use of it refuses."""

    def __init__(self, route: str) -> None:
        object.__setattr__(self, "_route", route)

    def __getattr__(self, name: str) -> Any:
        # Protocol lookups (`copy`, `pickle`, `inspect` ask for `__deepcopy__`,
        # `__reduce_ex__`…) expect AttributeError and nothing else: they are a
        # question about the object, not a use of the session.
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        raise UnenforcedCallError(_message(self._route))

    def __repr__(self) -> str:
        return f"<refused session: {self._route}>"


setattr(_RefusedSession, _REFUSED, True)


def _is_refused(value: Any) -> bool:
    return bool(getattr(type(value), _REFUSED, False)) or bool(
        getattr(value, _REFUSED, False)
    )


def _shadow(target: Any, name: str, value: Any, undo: list[Callable[[], None]]) -> bool:
    """Set ``name`` on the instance ``target`` and read it back; say if it took.

    The undo step restores exactly what was there: an own attribute is put
    back, an attribute the instance did not have is removed again.
    """
    state = getattr(target, "__dict__", None)
    had_own = isinstance(state, dict) and name in state
    previous = state.get(name) if isinstance(state, dict) else None
    try:
        setattr(target, name, value)
    except Exception:
        return False
    current = getattr(target, "__dict__", {}).get(name)
    if current is not value:
        # The write went where it cannot be read back (a slot, a store of the
        # object's own). The wrap is refused for it, so it is not left behind.
        with contextlib.suppress(Exception):
            if getattr(target, name, None) is value:
                delattr(target, name)
        return False

    def restore() -> None:
        with contextlib.suppress(Exception):  # a hostile setter: nothing to claim
            if had_own:
                setattr(target, name, previous)
            else:
                delattr(target, name)

    undo.append(restore)
    return True


def _resolve(client: Any, path: str) -> Any:
    """The resource at ``path``, or ``None`` on a version that has none there."""
    node = client
    for part in path.split("."):
        try:
            node = getattr(node, part)
        except AttributeError:
            return None
    return node


def _close_openai(client: Any, undo: list[Callable[[], None]]) -> str | None:
    for name in _OPENAI_HELPERS:
        if not callable(getattr(type(client), name, None)):
            continue
        if _is_refused(getattr(client, name)):
            continue
        if not _shadow(client, name, _refusal("A WebSocket route"), undo):
            return f"`{name}`"
    for path in OPENAI_SESSIONS:
        resource = _resolve(client, path)
        connect = getattr(resource, "connect", None) if resource is not None else None
        if not callable(connect) or _is_refused(connect):
            continue
        route = f"`{path}.connect()`"
        if not _shadow(resource, "connect", _refusal(route), undo):
            return route
    return None


class _RefusedOptions(Mapping[str, Any]):
    """Stands where google-genai keeps its WebSocket connection options.

    Every session the library opens spreads them into the `websockets` call
    just before it dials, Live Interactions included, which reads its address
    elsewhere; nothing that sends over HTTP reads them after the client is
    built. So reading them is opening a session, and it refuses.
    """

    def __init__(self, route: str) -> None:
        self._route = route

    def __getitem__(self, _key: str) -> Any:
        raise UnenforcedCallError(_message(self._route))

    def __iter__(self) -> Iterator[str]:
        raise UnenforcedCallError(_message(self._route))

    def __len__(self) -> int:
        raise UnenforcedCallError(_message(self._route))

    def __repr__(self) -> str:
        return f"<refused session options: {self._route}>"


setattr(_RefusedOptions, _REFUSED, True)


def _close_genai(client: Any, undo: list[Callable[[], None]]) -> str | None:
    state = getattr(client, "__dict__", None)
    api_client = state.get("_api_client") if isinstance(state, dict) else None
    if api_client is None:
        return None
    method = getattr(api_client, "_websocket_base_url", None)
    if callable(method) and not _is_refused(method):
        route = "`aio.live.connect()`"
        if not _shadow(api_client, "_websocket_base_url", _refusal(route), undo):
            return route
    # Live Interactions (google-genai 3.6) builds its address from the HTTP
    # options instead, so it is closed at its entry, and underneath at the
    # connection options every session spreads into `websockets` — which also
    # holds when the cached `interactions` object is rebuilt after wrap().
    route = "`aio.interactions.connect()`"
    options = getattr(api_client, "__dict__", {}).get("_websocket_ssl_ctx")
    if (
        isinstance(options, Mapping)
        and not _is_refused(options)
        and not _shadow(api_client, "_websocket_ssl_ctx", _RefusedOptions(route), undo)
    ):
        return route
    interactions = getattr(getattr(client, "aio", None), "interactions", None)
    connect = getattr(interactions, "connect", None)
    if (
        callable(connect)
        and not _is_refused(connect)
        and not _shadow(interactions, "connect", _refusal(route), undo)
    ):
        return route
    return None


def _close_mistral(client: Any, undo: list[Callable[[], None]]) -> str | None:
    try:
        audio = client.audio
    except AttributeError:
        return None
    for name in MISTRAL_AUDIO_SESSIONS:
        if not isinstance(getattr(type(audio), name, None), property):
            continue
        cached = getattr(audio, "__dict__", {}).get(f"_{name}")
        if _is_refused(cached):
            continue
        route = f"`audio.{name}.connect()`"
        stand_in = _RefusedSession(route)
        # Read back through the property itself: it builds a session object
        # only when none is cached, so a version that stopped caching would
        # hand back a live one here, and the client is then refused.
        if not _shadow(audio, f"_{name}", stand_in, undo) or (
            getattr(audio, name) is not stand_in
        ):
            return route
    return None


#: Which closer a client's library takes, by the top-level module of a class.
_CLOSERS: dict[str, Callable[[Any, list[Callable[[], None]]], str | None]] = {
    "openai": _close_openai,
    "google.genai": _close_genai,
    "mistralai": _close_mistral,
}


def close(client: Any, undo: list[Callable[[], None]]) -> str | None:
    """Refuse every session ``client`` can open; name a route that stayed open.

    ``None`` means every route this library has is closed on this instance, or
    that the client belongs to no library known to open one (``anthropic``,
    a test double). Each patch made appends its reversal to ``undo``, so the
    caller can take back everything a failed wrap did.

    The library is read along the client's ancestry, nearest class first, and
    not from its own class alone: a subclass an application defines lives in the
    application's module, is wrapped with ``adapter=``, and opens every session
    its parent opens.
    """
    for ancestor in type(client).__mro__:
        module = ancestor.__module__
        for library, closer in _CLOSERS.items():
            if module == library or module.startswith(library + "."):
                return closer(client, undo)
    return None
