"""What an error says to the person who wrote the prompt: `user_message()`.

Every SDK error keeps its developer message (`str(error)`) and gains one ready
to show in a chat, in English or French, read from
`packages/descriptors/user-messages.json` (bundled byte-identical in both
SDKs). The words are pinned below for the cases a chat meets most; the rest is
held by property: every error answers in both languages, and no answer ever
carries a value of the prompt, an identifier, a key, a field name, the cloud's
detail or the label of an organization's own entry. `check_sdk_parity.sh`
holds Node to the same words.
"""

from __future__ import annotations

import inspect
import json
import re
from pathlib import Path
from typing import Any

import httpx
import pytest

from _signed_policy import NOW, Cloud, policy_document
from idside import _content_policy, consent, exceptions
from idside._transport import HttpConsentClient
from idside._user_messages import user_message_for
from idside.exceptions import (
    ActSignatureError,
    AuthenticationError,
    BindingRequiredError,
    ConsentDeniedError,
    ConsentRefreshRequiredError,
    ConsentUnreachableError,
    ContentBlockedError,
    IDSideError,
    InvalidBindingError,
    MissingCredentialError,
    QuotaExceededError,
    RateLimitedError,
    ToolUseRefusedError,
    UnenforcedCallError,
)

_PYTHON_PKG = Path(__file__).resolve().parents[1]
_DESCRIPTORS = _PYTHON_PKG.parent / "descriptors"
_CANONICAL = _DESCRIPTORS / "user-messages.json"
_COPIES = {
    "python": _PYTHON_PKG / "src" / "idside" / "user-messages.json",
    "node": _PYTHON_PKG.parent / "node" / "src" / "user-messages.json",
}
_DATA: dict[str, Any] = json.loads(_CANONICAL.read_text(encoding="utf-8"))
_RULES: dict[str, Any] = json.loads(
    (_DESCRIPTORS / "content-rules.json").read_text(encoding="utf-8")
)

#: Every class a caller can catch, the Python-only BaseException included.
_CLASSES = sorted(
    (
        cls
        for _, cls in inspect.getmembers(exceptions, inspect.isclass)
        if cls.__module__ == exceptions.__name__
        and (issubclass(cls, IDSideError) or cls is UnenforcedCallError)
    ),
    key=lambda cls: cls.__name__,
)

#: What a developer message, a posture or a reason may carry and a person must
#: never read: a fragment of a key, an identifier, a custom label, a field.
_TRAP = "TRAP-sk_live_4f9h2m3 usr_marie_456 PROJECT_ATLAS extra_body"


def _instance(cls: type[BaseException]) -> Any:
    if cls is ContentBlockedError:
        return ContentBlockedError({"credit_card": 1})
    if cls is MissingCredentialError:
        return MissingCredentialError(
            _TRAP, posture="zero_retention", provider="openai", provisioned=("x",)
        )
    if cls is ConsentDeniedError:
        return ConsentDeniedError(_TRAP, reason="insufficient_scope")
    return cls(_TRAP)


# ── The data file ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize("sdk", sorted(_COPIES))
def test_bundled_messages_are_byte_identical(sdk: str) -> None:
    assert _COPIES[sdk].read_bytes() == _CANONICAL.read_bytes(), (
        f"the {sdk} copy of user-messages.json diverged from "
        "packages/descriptors/user-messages.json; copy the canonical file over it."
    )


def test_every_catalogue_rule_has_a_phrase() -> None:
    """A detector added to the catalogue without words fails here, not in a chat."""
    detectors = {detector["id"] for detector in _RULES["detectors"]}
    rules = set(_DATA["content_blocked"]["rules"])
    assert detectors - rules == set()
    assert rules - detectors == {"attachments"}


def _texts() -> list[tuple[str, str]]:
    blocked = _DATA["content_blocked"]
    found: list[tuple[str, str]] = []
    for key, message in _DATA["messages"].items():
        found += [(f"messages.{key}.{lang}", message[lang]) for lang in ("en", "fr")]
    for lang in ("en", "fr"):
        sentences = blocked[lang]
        found += [(f"{lang}.{k}", sentences[k]) for k in ("lead", "found", "why")]
        found += [(f"{lang}.remove.{k}", v) for k, v in sentences["remove"].items()]
    for group in ("phrases", "rules"):
        for key, phrase in blocked[group].items():
            for lang in ("en", "fr"):
                found += [
                    (f"{group}.{key}.{lang}.{n}", phrase[lang][n])
                    for n in ("one", "other")
                ]
    return found


def test_every_text_is_written_in_both_languages() -> None:
    assert _DATA["locales"] == ["en", "fr"]
    assert _DATA["default_locale"] == "en"
    texts = _texts()
    assert len(texts) > 190
    for where, text in texts:
        assert isinstance(text, str) and text.strip() == text and text, where
        placeholders = re.findall(r"\{[^}]*\}", text)
        assert placeholders == (["{list}"] if where.endswith(".found") else []), where


def test_no_text_claims_what_the_product_never_claims() -> None:
    banned = re.compile(
        r"guarant|certif|attest|garanti|infalsifiable|\bID Side\b|idside|"
        r"\berror|erreur|\bSDK\b|policy|politique",
        re.IGNORECASE,
    )
    for where, text in _texts():
        if where.startswith("rules.key_idside."):
            continue  # the one rule that names the key it finds
        assert not banned.search(text), (where, text)


def test_every_class_named_exists_and_every_key_has_words() -> None:
    names = {cls.__name__ for cls in _CLASSES}
    assert set(_DATA["errors"]) <= names
    keys = set(_DATA["errors"].values()) | set(_DATA["denied_reasons"].values())
    composed = {"content_blocked"}
    assert keys - composed <= set(_DATA["messages"])
    assert {"default", "denied", "content_too_large"} <= set(_DATA["messages"])


# ── Words a chat shows, pinned ──────────────────────────────────────────────────


def test_a_blocked_card_number() -> None:
    error = ContentBlockedError({"credit_card": 1})
    assert error.user_message() == (
        "Your message was not sent. It contains a bank card number. Your "
        "organization does not allow this content to be sent to an AI. Remove "
        "this information, then send your message again."
    )
    assert error.user_message("fr") == (
        "Votre message n'a pas été envoyé. Il contient un numéro de carte "
        "bancaire. Votre organisation n'autorise pas l'envoi de ce contenu à une "
        "IA. Retirez cette information, puis renvoyez votre message."
    )


def test_two_card_numbers_are_plural() -> None:
    error = ContentBlockedError({"credit_card": 2})
    assert "It contains bank card numbers." in error.user_message("en")
    assert (
        "Il contient des numéros de carte bancaire. Votre organisation"
        in error.user_message("fr")
    )
    assert error.user_message("fr").endswith(
        "Retirez ces informations, puis renvoyez votre message."
    )


def test_two_and_three_kinds_are_listed() -> None:
    two = ContentBlockedError({"iban": 1, "email": 3})
    assert "It contains an email address" not in two.user_message()
    assert "It contains email addresses and a bank account number (IBAN)." in (
        two.user_message()
    )
    assert (
        "Il contient des adresses e-mail et un numéro de compte bancaire (IBAN)."
        in (two.user_message("fr"))
    )
    three = ContentBlockedError({"phone": 1, "email": 1, "fr_nir": 1})
    assert (
        "It contains an email address, a social security number and a phone number."
        in three.user_message()
    )
    assert (
        "Il contient une adresse e-mail, un numéro de sécurité sociale et un "
        "numéro de téléphone." in three.user_message("fr")
    )


def test_past_three_kinds_the_rest_is_summed_up() -> None:
    error = ContentBlockedError({"email": 1, "phone": 1, "iban": 1, "jwt": 1})
    assert (
        "It contains an email address, a bank account number (IBAN) and other "
        "information your organization protects." in error.user_message()
    )
    assert (
        "Il contient une adresse e-mail, un numéro de compte bancaire (IBAN) et "
        "d'autres informations que votre organisation protège."
        in error.user_message("fr")
    )


def test_custom_entries_never_say_their_label() -> None:
    one = ContentBlockedError({"custom:PROJECT_ATLAS": 1})
    assert "It contains a term your organization has listed." in one.user_message()
    assert "Il contient un terme que votre organisation a listé." in (
        one.user_message("fr")
    )
    two = ContentBlockedError({"custom:PROJECT_ATLAS": 1, "custom:CLIENT_X": 1})
    assert "It contains terms your organization has listed." in two.user_message()
    assert "Il contient des termes que votre organisation a listés." in (
        two.user_message("fr")
    )
    mixed = ContentBlockedError({"custom:B": 1, "credit_card": 1, "custom:A": 1})
    assert (
        "It contains a bank card number and terms your organization has listed."
        in mixed.user_message()
    )


def test_attachments() -> None:
    one = ContentBlockedError({"attachments": 1})
    assert one.user_message() == (
        "Your message was not sent. It contains an attachment. Your organization "
        "does not allow this content to be sent to an AI. Remove the attachment, "
        "then send your message again."
    )
    assert one.user_message("fr").endswith(
        "Il contient une pièce jointe. Votre organisation n'autorise pas l'envoi "
        "de ce contenu à une IA. Retirez la pièce jointe, puis renvoyez votre "
        "message."
    )
    two = ContentBlockedError({"attachments": 2})
    assert two.user_message().endswith(
        "Remove the attachments, then send your message again."
    )
    assert two.user_message("fr").endswith(
        "Retirez les pièces jointes, puis renvoyez votre message."
    )
    mixed = ContentBlockedError({"attachments": 1, "email": 1})
    assert "It contains an attachment and an email address." in mixed.user_message()
    assert mixed.user_message().endswith("Remove them, then send your message again.")
    assert mixed.user_message("fr").endswith(
        "Retirez-les, puis renvoyez votre message."
    )


def test_too_large_is_told_on_its_own() -> None:
    expected = {
        "en": "Your message was not sent. It is too long or too complex to be "
        "checked. Shorten it, then send it again.",
        "fr": "Votre message n'a pas été envoyé. Il est trop long ou trop complexe "
        "pour être vérifié. Raccourcissez-le, puis renvoyez-le.",
    }
    for blocked in ({"size_limit": 1}, {"size_limit": 1, "email": 4}):
        error = ContentBlockedError(blocked)
        assert error.user_message() == expected["en"]
        assert error.user_message("fr") == expected["fr"]


def test_an_id_this_release_does_not_know() -> None:
    one = ContentBlockedError({"key_newprovider": 1})
    assert "It contains information your organization protects." in (one.user_message())
    assert "key_newprovider" not in one.user_message()
    assert "Il contient une information que votre organisation protège." in (
        one.user_message("fr")
    )
    many = ContentBlockedError({"key_a": 1, "key_b": 1})
    assert "Il contient des informations que votre organisation protège." in (
        many.user_message("fr")
    )
    empty = ContentBlockedError({})
    assert "It contains information your organization protects." in (
        empty.user_message()
    )


def test_odd_counts_never_raise() -> None:
    error = ContentBlockedError({"email": 1})
    error.blocked = {"email": "2", "phone": True, "iban": float("nan")}  # type: ignore[dict-item]
    assert (
        "It contains an email address, a bank account number (IBAN) and a phone "
        "number." in error.user_message()
    )
    error.blocked = {7: 2, "email": 1}  # type: ignore[dict-item]
    assert (
        "It contains an email address and information your organization protects."
        in error.user_message()
    )
    error.blocked = {"email": 2.5}
    assert "It contains email addresses." in error.user_message()
    error.blocked = None  # type: ignore[assignment]
    assert "information your organization protects" in error.user_message()
    # An int no float can hold is what Node reads as Infinity: counted once.
    error.blocked = {"email": 10**400}
    assert "It contains an email address." in error.user_message()
    assert (
        ContentBlockedError({"iban": 10**400})
        .user_message("fr")
        .endswith("Retirez cette information, puis renvoyez votre message.")
    )
    # Counts are added as Node adds them, so a sum past a float is plural.
    error.blocked = {"custom:A": 10**308, "custom:B": 10**308, "custom:C": 1.5}
    assert "It contains terms your organization has listed." in error.user_message()


@pytest.mark.parametrize(
    ("reason", "en", "fr"),
    [
        (
            "policy_hold",
            "Your message was not sent. Your organization does not allow this AI "
            "provider for this request. Contact your administrator.",
            "Votre message n'a pas été envoyé. Votre organisation n'autorise pas ce "
            "fournisseur d'IA pour cette demande. Contactez votre administrateur.",
        ),
        (
            "fraud_suspended",
            "Your message was not sent. This AI feature is not available right now. "
            "Contact the team that runs this app.",
            "Votre message n'a pas été envoyé. Cette fonction d'IA n'est pas "
            "disponible pour le moment. Contactez l'équipe qui gère cette application.",
        ),
        (
            "organization_suspended",
            "Your message was not sent. Your organization's access to this AI "
            "feature is paused. Contact your administrator.",
            "Votre message n'a pas été envoyé. L'accès de votre organisation à cette "
            "fonction d'IA est suspendu. Contactez votre administrateur.",
        ),
        *(
            (
                reason,
                "Your message was not sent. This request is not allowed. Contact the "
                "team that runs this app.",
                "Votre message n'a pas été envoyé. Cette demande n'est pas autorisée. "
                "Contactez l'équipe qui gère cette application.",
            )
            for reason in (None, "insufficient_scope", "toString", 403, ["policy_hold"])
        ),
    ],
)
def test_a_denial_by_reason(reason: Any, en: str, fr: str) -> None:
    error = ConsentDeniedError("Consent denied (HTTP 403).", reason=reason)
    assert error.user_message() == en
    assert error.user_message("fr") == fr


@pytest.mark.parametrize(
    ("error", "fr"),
    [
        (
            ConsentUnreachableError("x"),
            "Votre message n'a pas été envoyé. Le service qui le vérifie ne répond pas "
            "pour le moment. Réessayez dans un instant.",
        ),
        (
            ToolUseRefusedError("x"),
            "Votre message n'a pas été envoyé. Cette demande laisse l'IA utiliser des "
            "outils pour agir seule, ce qui n'est pas autorisé ici. Contactez "
            "l'équipe qui gère cette application.",
        ),
        (
            QuotaExceededError("x"),
            "Votre message n'a pas été envoyé. Cette fonction d'IA a atteint sa limite "
            "d'utilisation pour le moment. Contactez l'équipe qui gère cette "
            "application.",
        ),
        (
            RateLimitedError("x"),
            "Votre message n'a pas été envoyé. Il y a trop de demandes en ce moment. "
            "Attendez un instant, puis réessayez.",
        ),
        (
            MissingCredentialError("x", posture="zdr", provider="mistral"),
            "Votre message n'a pas été envoyé. Un réglage technique de cette "
            "application manque ou est incorrect. Contactez l'équipe qui la gère.",
        ),
        (
            AuthenticationError("x"),
            "Votre message n'a pas été envoyé. Un réglage technique de cette "
            "application manque ou est incorrect. Contactez l'équipe qui la gère.",
        ),
        (
            UnenforcedCallError("x"),
            "Votre message n'a pas été envoyé. Un réglage technique de cette "
            "application manque ou est incorrect. Contactez l'équipe qui la gère.",
        ),
        (
            InvalidBindingError("x"),
            "Votre message n'a pas été envoyé. Vos choix de confidentialité doivent "
            "être confirmés à nouveau. Ouvrez vos choix de confidentialité, "
            "confirmez-les, puis renvoyez votre message.",
        ),
        (
            BindingRequiredError("x"),
            "Votre message n'a pas été envoyé. Vous n'avez pas encore fait vos choix "
            "de confidentialité. Faites vos choix, puis renvoyez votre message.",
        ),
        (
            ConsentRefreshRequiredError("x"),
            "Votre message n'a pas été envoyé. Cette application a changé et a de "
            "nouveau besoin de vos choix de confidentialité. Revoyez vos choix, puis "
            "renvoyez votre message.",
        ),
        (
            ActSignatureError("x"),
            "Cette preuve n'a pas pu être vérifiée. Ne vous y fiez pas.",
        ),
        (
            IDSideError("x"),
            "Votre message n'a pas été envoyé à cause d'un problème. Réessayez plus "
            "tard. Si cela continue, contactez l'équipe qui gère cette application.",
        ),
    ],
    ids=lambda value: type(value).__name__ if isinstance(value, BaseException) else "",
)
def test_each_error_in_french(error: Any, fr: str) -> None:
    assert error.user_message("fr") == fr
    assert error.user_message(locale="fr") == fr


def test_a_subclass_of_the_callers_own_inherits_its_parents_words() -> None:
    class AppQuota(QuotaExceededError):
        pass

    class AppError(IDSideError):
        pass

    assert AppQuota("x").user_message() == QuotaExceededError("x").user_message()
    assert AppError("x").user_message() == IDSideError("x").user_message()


# ── Languages ───────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "locale", ["fr", "FR", "fr-FR", "fr-fr", "fr_CA", "Fr-be", "fr-", "fr_"]
)
def test_a_french_language_tag_is_french(locale: str) -> None:
    error = QuotaExceededError("x")
    assert error.user_message(locale) == error.user_message("fr")
    assert error.user_message(locale).startswith("Votre message n'a pas été envoyé.")


@pytest.mark.parametrize(
    "locale",
    [
        "en", "EN", "en-GB", "en_US", "de", "de-FR", "", "-fr", "_fr", " fr",
        "fr ", "french", "f", "fra", "fr;q=0.9", "constructor", "__proto__",
        None, 42, ["fr"], {}, b"fr",
    ],
)  # fmt: skip
def test_any_other_language_is_english(locale: Any) -> None:
    error = QuotaExceededError("x")
    assert error.user_message(locale) == error.user_message()
    assert error.user_message().startswith("Your message was not sent.")


# ── Never a value, an identifier or a detail ────────────────────────────────────


@pytest.mark.parametrize("cls", _CLASSES, ids=lambda cls: cls.__name__)
def test_every_error_answers_without_leaking(cls: type[BaseException]) -> None:
    error = _instance(cls)
    assert str(error)  # the developer's message is untouched
    for locale in ("en", "fr"):
        said = error.user_message(locale)
        assert said and said[0].isupper() and said.endswith("."), said
        for fragment in [*_TRAP.split(), "zero_retention", "openai", "_", "HTTP", "("]:
            assert fragment not in said, (cls.__name__, locale, fragment)


def test_the_developer_message_is_unchanged() -> None:
    assert str(ContentBlockedError({"credit_card": 1, "custom:PROJECT": 2})) == (
        "The organization's prompt-cleaning policy blocks this call: it found "
        "credit_card (1), custom:PROJECT (2). The AI call was not made and nothing "
        "of it was sent; remove that content and try again."
    )


@pytest.fixture
def _frozen_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_content_policy, "clock", lambda: float(NOW))


@pytest.mark.usefixtures("_frozen_clock")
def test_a_real_block_says_nothing_of_what_it_found() -> None:
    """Through a real OpenAI client: the person reads the kind, never the value."""
    openai = pytest.importorskip("openai")
    sent: list[bytes] = []
    card = "4111 1111" + " 1111 1111"
    term = "Projet " + "Orion"
    policy = policy_document(
        detectors={"credit_card": "block", "email": "mask"},
        custom=[
            {"kind": "term", "value": term, "action": "block", "label": "CODENAME"}
        ],
    )
    cloud = Cloud(policy=policy)
    raw = openai.OpenAI(
        api_key="sk-test",  # pragma: allowlist secret
        max_retries=0,
        http_client=httpx.Client(
            transport=httpx.MockTransport(
                lambda request: sent.append(request.content) or httpx.Response(500)
            )
        ),
    )
    client = consent.wrap(
        raw,
        consent_client=HttpConsentClient(
            "https://cloud.example.test", transport=httpx.MockTransport(cloud.handle)
        ),
    )
    with pytest.raises(ContentBlockedError) as caught:
        client.chat.completions.create(
            model="gpt-4o",
            messages=[
                {
                    "role": "user",
                    "content": f"Pay with {card} for {term}, marie@example.com",
                }
            ],
        )
    assert sent == []
    assert caught.value.blocked == {"credit_card": 1, "custom:CODENAME": 1}
    windows = {
        value[i : i + 4] for value in (card, term, "marie@example.com")
        for i in range(len(value) - 3)
    }  # fmt: skip
    for locale in ("en", "fr"):
        said = caught.value.user_message(locale)
        assert not re.search(r"\d", said)
        assert [w for w in windows if w in said] == []
        for fragment in ("CODENAME", "custom", "credit_card", "Orion", "@"):
            assert fragment.lower() not in said.lower()
    assert caught.value.user_message() == (
        "Your message was not sent. It contains a bank card number and a term your "
        "organization has listed. Your organization does not allow this content to "
        "be sent to an AI. Remove this information, then send your message again."
    )


def test_an_ancestry_naming_no_listed_class_gets_the_general_words() -> None:
    general = IDSideError("x").user_message("fr")
    assert user_message_for(ValueError("x"), "fr") == general
