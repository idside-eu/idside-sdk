# Patents: https://sdk.idside.eu/patents
# This software may be covered by the patents and applications listed there.

"""What an error says to the person who wrote the prompt.

The words live in ``user-messages.json``, bundled byte-identical in both SDKs,
so a chat built on either shows the same sentence for the same refusal. This
module only picks and assembles them. Its inputs are the error's class, a
denial's ``reason`` and the rule ids a block reports, nothing else: never the
developer message, which may carry the cloud's detail, and never a value, so
nothing the prompt held can reach the sentence.

Called from inside an exception handler, it never raises: any locale it does
not know is English, and a block whose fields a caller changed is read as best
it can be. The file is read at import, so a package shipped without it fails
on ``import idside``, not in the middle of a handler.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any

_DATA: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parent / "user-messages.json").read_text(encoding="utf-8")
)
_LOCALES: tuple[str, ...] = tuple(_DATA["locales"])
_DEFAULT_LOCALE: str = _DATA["default_locale"]
_ERRORS: dict[str, str] = _DATA["errors"]
_REASONS: dict[str, str] = _DATA["denied_reasons"]
_MESSAGES: dict[str, dict[str, str]] = _DATA["messages"]
_BLOCKED: dict[str, Any] = _DATA["content_blocked"]
_EXCEPTIONS_MODULE = "idside.exceptions"
_CUSTOM_PREFIX = "custom:"
_SIZE_LIMIT = "size_limit"
_ATTACHMENTS = "attachments"


_SUBTAG_END = re.compile(r"[-_]")
_LETTERS = re.compile(r"[A-Za-z]+")


def _language(locale: object) -> str:
    """The language of a tag such as ``"fr-FR"``: its first subtag, lowercased.

    What a browser or an ``Accept-Language`` entry gives (``"fr-FR"``,
    ``"fr_CA"``, ``"FR"``) is French; whatever else, a non-string included, is
    the default. Only ASCII letters are lowercased, as Node does.
    """
    if not isinstance(locale, str):
        return _DEFAULT_LOCALE
    subtag = _SUBTAG_END.split(locale, maxsplit=1)[0]
    if not _LETTERS.fullmatch(subtag):
        return _DEFAULT_LOCALE
    subtag = subtag.lower()
    return subtag if subtag in _LOCALES else _DEFAULT_LOCALE


def _key(cls: type) -> str:
    """The message key of the nearest SDK class in ``cls``'s ancestry."""
    for ancestor in cls.__mro__:
        if ancestor.__module__ == _EXCEPTIONS_MODULE and ancestor.__name__ in _ERRORS:
            return _ERRORS[ancestor.__name__]
    return "default"


def _count(value: object) -> float:
    """A rule's count as a number; anything that is not one counts once.

    Read as a float, as Node reads every number: an int no float can hold is
    Infinity there, so it counts once here too, and adding two counts never
    overflows.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 1
    try:
        number = float(value)
    except OverflowError:
        return 1
    return number if math.isfinite(number) else 1


def _phrase_key(rule: object) -> str:
    if not isinstance(rule, str):
        return "other"
    if rule.startswith(_CUSTOM_PREFIX):
        return "custom"
    return rule if rule in _BLOCKED["rules"] else "other"


def _phrase(key: str, count: float, language: str) -> str:
    group = _BLOCKED["rules"] if key in _BLOCKED["rules"] else _BLOCKED["phrases"]
    forms: dict[str, str] = group[key][language]
    return forms["other"] if count > 1 else forms["one"]


def _listed(items: list[str], conjunction: str) -> str:
    if len(items) == 1:
        return items[0]
    return f"{', '.join(items[:-1])} {conjunction} {items[-1]}"


def _content_blocked(blocked: object, language: str) -> str:
    rules: Mapping[object, object] = blocked if isinstance(blocked, Mapping) else {}
    if _SIZE_LIMIT in rules:
        return _MESSAGES["content_too_large"][language]
    named = sorted(rule for rule in rules if isinstance(rule, str))
    ordered = [*named, *(rule for rule in rules if not isinstance(rule, str))]
    counts: dict[str, float] = {}
    for rule in ordered:
        key = _phrase_key(rule)
        counts[key] = counts.get(key, 0) + _count(rules[rule])
    if not counts:
        counts["other"] = 1
    keys = list(counts)
    limit: int = _BLOCKED["max_listed"]
    phrases = [_phrase(key, counts[key], language) for key in keys]
    if len(phrases) > limit:
        phrases = [*phrases[: limit - 1], _phrase("others", 2, language)]
    sentences: dict[str, Any] = _BLOCKED[language]
    remove: dict[str, str] = sentences["remove"]
    if keys == [_ATTACHMENTS]:
        action = remove[
            "attachments_other" if counts[_ATTACHMENTS] > 1 else "attachments_one"
        ]
    elif _ATTACHMENTS in keys:
        action = remove["mixed"]
    elif len(keys) == 1 and counts[keys[0]] <= 1:
        action = remove["information_one"]
    else:
        action = remove["information_other"]
    found = sentences["found"].replace("{list}", _listed(phrases, sentences["and"]))
    return " ".join((sentences["lead"], found, sentences["why"], action))


def user_message_for(error: object, locale: object) -> str:
    """The sentence to show the person who wrote the prompt, for ``error``."""
    language = _language(locale)
    key = _key(type(error))
    if key == "content_blocked":
        return _content_blocked(getattr(error, "blocked", None), language)
    if key == "denied":
        reason = getattr(error, "reason", None)
        if isinstance(reason, str) and reason in _REASONS:
            key = _REASONS[reason]
    return _MESSAGES[key][language]
