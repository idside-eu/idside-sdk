import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import * as exceptions from "../src/exceptions.ts";
import {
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
} from "../src/exceptions.ts";
import { wrap } from "../src/consent.ts";
import { GenericAdapter } from "../src/adapters/index.ts";
import { loadDescriptors } from "../src/descriptors.ts";
import { contentPolicyDigest } from "../src/cleaning/index.ts";
import { PolicyState } from "../src/contentPolicy.ts";
import { renderUserMessage } from "../src/userMessages.ts";

// What an error says to the person who wrote the prompt: `userMessage()`. The
// same cases as packages/python/tests/test_user_messages.py; the words come
// from packages/descriptors/user-messages.json, bundled byte-identical, and
// check_sdk_parity.sh compares both SDKs sentence by sentence.

const here = dirname(fileURLToPath(import.meta.url));
const canonical = readFileSync(join(here, "..", "..", "descriptors", "user-messages.json"));
const data = JSON.parse(canonical.toString("utf8")) as { errors: Record<string, string> };

/** Every error class the package exports from its exceptions module. */
const classes = Object.entries(exceptions)
  .filter(([, value]) => typeof value === "function" && (value === IDSideError || value.prototype instanceof IDSideError))
  .sort(([a], [b]) => (a < b ? -1 : 1)) as [string, new (...args: never[]) => IDSideError][];

const TRAP = "TRAP-sk_live_4f9h2m3 usr_marie_456 PROJECT_ATLAS extra_body";

function instance(name: string, cls: new (...args: never[]) => IDSideError): IDSideError {
  if (name === "ContentBlockedError") return new ContentBlockedError({ credit_card: 1 });
  if (name === "MissingCredentialError") {
    return new MissingCredentialError(TRAP, { posture: "zero_retention", provider: "openai", provisioned: ["x"] });
  }
  if (name === "ConsentDeniedError") return new ConsentDeniedError(TRAP, { reason: "insufficient_scope" });
  return new (cls as unknown as new (message: string) => IDSideError)(TRAP);
}

test("the bundled messages are byte-identical to the canonical file", () => {
  assert.ok(readFileSync(join(here, "..", "src", "user-messages.json")).equals(canonical));
});

test("every class the file names is one this package exports", () => {
  const names = new Set(classes.map(([name]) => name));
  for (const name of Object.keys(data.errors)) assert.ok(names.has(name), name);
});

test("a blocked card number", () => {
  const error = new ContentBlockedError({ credit_card: 1 });
  assert.equal(
    error.userMessage(),
    "Your message was not sent. It contains a bank card number. Your organization does not allow this content " +
      "to be sent to an AI. Remove this information, then send your message again.",
  );
  assert.equal(
    error.userMessage("fr"),
    "Votre message n'a pas été envoyé. Il contient un numéro de carte bancaire. Votre organisation n'autorise " +
      "pas l'envoi de ce contenu à une IA. Retirez cette information, puis renvoyez votre message.",
  );
});

test("two card numbers are plural", () => {
  const error = new ContentBlockedError({ credit_card: 2 });
  assert.ok(error.userMessage("en").includes("It contains bank card numbers."));
  assert.ok(error.userMessage("fr").endsWith("Retirez ces informations, puis renvoyez votre message."));
});

test("two, three and more kinds are listed", () => {
  assert.ok(
    new ContentBlockedError({ iban: 1, email: 3 })
      .userMessage("fr")
      .includes("Il contient des adresses e-mail et un numéro de compte bancaire (IBAN)."),
  );
  assert.ok(
    new ContentBlockedError({ phone: 1, email: 1, fr_nir: 1 })
      .userMessage()
      .includes("It contains an email address, a social security number and a phone number."),
  );
  assert.ok(
    new ContentBlockedError({ email: 1, phone: 1, iban: 1, jwt: 1 })
      .userMessage("fr")
      .includes(
        "Il contient une adresse e-mail, un numéro de compte bancaire (IBAN) et d'autres informations que votre " +
          "organisation protège.",
      ),
  );
});

test("custom entries never say their label", () => {
  assert.ok(
    new ContentBlockedError({ "custom:PROJECT_ATLAS": 1 })
      .userMessage("fr")
      .includes("Il contient un terme que votre organisation a listé."),
  );
  const two = new ContentBlockedError({ "custom:PROJECT_ATLAS": 1, "custom:CLIENT_X": 1 });
  assert.ok(two.userMessage("fr").includes("Il contient des termes que votre organisation a listés."));
  assert.ok(!two.userMessage().includes("PROJECT"));
  assert.ok(
    new ContentBlockedError({ "custom:B": 1, credit_card: 1, "custom:A": 1 })
      .userMessage()
      .includes("It contains a bank card number and terms your organization has listed."),
  );
});

test("attachments", () => {
  assert.equal(
    new ContentBlockedError({ attachments: 1 }).userMessage(),
    "Your message was not sent. It contains an attachment. Your organization does not allow this content to be " +
      "sent to an AI. Remove the attachment, then send your message again.",
  );
  assert.ok(
    new ContentBlockedError({ attachments: 2 })
      .userMessage("fr")
      .endsWith("Retirez les pièces jointes, puis renvoyez votre message."),
  );
  const mixed = new ContentBlockedError({ attachments: 1, email: 1 });
  assert.ok(mixed.userMessage().includes("It contains an attachment and an email address."));
  assert.ok(mixed.userMessage("fr").endsWith("Retirez-les, puis renvoyez votre message."));
});

test("too large is told on its own", () => {
  const blocks: Record<string, number>[] = [{ size_limit: 1 }, { size_limit: 1, email: 4 }];
  for (const blocked of blocks) {
    const error = new ContentBlockedError(blocked);
    assert.equal(
      error.userMessage("fr"),
      "Votre message n'a pas été envoyé. Il est trop long ou trop complexe pour être vérifié. " +
        "Raccourcissez-le, puis renvoyez-le.",
    );
  }
});

test("an id this release does not know, an empty block, and keys of Object.prototype", () => {
  assert.ok(
    new ContentBlockedError({ key_newprovider: 1 })
      .userMessage()
      .includes("It contains information your organization protects."),
  );
  assert.ok(
    new ContentBlockedError({ key_a: 1, key_b: 1 })
      .userMessage("fr")
      .includes("Il contient des informations que votre organisation protège."),
  );
  assert.ok(new ContentBlockedError({}).userMessage().includes("It contains information your organization protects."));
  for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const said = new ContentBlockedError(JSON.parse(`{"${key}": 1}`)).userMessage();
    assert.ok(said.includes("It contains information your organization protects."), key);
  }
});

test("odd counts never throw", () => {
  const error = new ContentBlockedError({ email: 1 });
  Object.defineProperty(error, "blocked", { value: { email: "2", iban: Number.NaN, phone: true } });
  assert.ok(
    error.userMessage().includes("It contains an email address, a bank account number (IBAN) and a phone number."),
  );
  Object.defineProperty(error, "blocked", { value: { email: 2.5 } });
  assert.ok(error.userMessage().includes("It contains email addresses."));
  Object.defineProperty(error, "blocked", { value: null });
  assert.ok(error.userMessage().includes("information your organization protects"));
  // A count no number can hold is Infinity, counted once, and Python reads an
  // int that large the same way; counts are added as numbers in both.
  Object.defineProperty(error, "blocked", { value: { email: JSON.parse("1e400") } });
  assert.ok(error.userMessage().includes("It contains an email address."));
  Object.defineProperty(error, "blocked", { value: { "custom:A": 1e308, "custom:B": 1e308, "custom:C": 1.5 } });
  assert.ok(error.userMessage().includes("It contains terms your organization has listed."));
});

const DENIED_OTHER = {
  en: "Your message was not sent. This request is not allowed. Contact the team that runs this app.",
  fr: "Votre message n'a pas été envoyé. Cette demande n'est pas autorisée. Contactez l'équipe qui gère cette application.",
};
const DENIALS: [unknown, string, string][] = [
  [
    "policy_hold",
    "Your message was not sent. Your organization does not allow this AI provider for this request. Contact your administrator.",
    "Votre message n'a pas été envoyé. Votre organisation n'autorise pas ce fournisseur d'IA pour cette demande. Contactez votre administrateur.",
  ],
  [
    "fraud_suspended",
    "Your message was not sent. This AI feature is not available right now. Contact the team that runs this app.",
    "Votre message n'a pas été envoyé. Cette fonction d'IA n'est pas disponible pour le moment. Contactez l'équipe qui gère cette application.",
  ],
  [
    "organization_suspended",
    "Your message was not sent. Your organization's access to this AI feature is paused. Contact your administrator.",
    "Votre message n'a pas été envoyé. L'accès de votre organisation à cette fonction d'IA est suspendu. Contactez votre administrateur.",
  ],
  ...[undefined, "insufficient_scope", "toString", "constructor", "__proto__", 403, ["policy_hold"]].map(
    (reason) => [reason, DENIED_OTHER.en, DENIED_OTHER.fr] as [unknown, string, string],
  ),
];
for (const [reason, en, fr] of DENIALS) {
  test(`a denial by reason ${JSON.stringify(reason)}`, () => {
    const error = new ConsentDeniedError("Consent denied (HTTP 403).", { reason: reason as string });
    assert.equal(error.userMessage(), en);
    assert.equal(error.userMessage("fr"), fr);
  });
}

const SETUP_FR =
  "Votre message n'a pas été envoyé. Un réglage technique de cette application manque ou est incorrect. " +
  "Contactez l'équipe qui la gère.";
const FRENCH: [IDSideError, string][] = [
  [
    new ConsentUnreachableError("x"),
    "Votre message n'a pas été envoyé. Le service qui le vérifie ne répond pas pour le moment. Réessayez dans un instant.",
  ],
  [
    new ToolUseRefusedError("x"),
    "Votre message n'a pas été envoyé. Cette demande laisse l'IA utiliser des outils pour agir seule, ce qui n'est " +
      "pas autorisé ici. Contactez l'équipe qui gère cette application.",
  ],
  [
    new QuotaExceededError("x"),
    "Votre message n'a pas été envoyé. Cette fonction d'IA a atteint sa limite d'utilisation pour le moment. " +
      "Contactez l'équipe qui gère cette application.",
  ],
  [
    new RateLimitedError("x"),
    "Votre message n'a pas été envoyé. Il y a trop de demandes en ce moment. Attendez un instant, puis réessayez.",
  ],
  [new MissingCredentialError("x", { posture: "zdr", provider: "mistral" }), SETUP_FR],
  [new AuthenticationError("x"), SETUP_FR],
  [new UnenforcedCallError("x"), SETUP_FR],
  [
    new InvalidBindingError("x"),
    "Votre message n'a pas été envoyé. Vos choix de confidentialité doivent être confirmés à nouveau. Ouvrez vos " +
      "choix de confidentialité, confirmez-les, puis renvoyez votre message.",
  ],
  [
    new BindingRequiredError("x"),
    "Votre message n'a pas été envoyé. Vous n'avez pas encore fait vos choix de confidentialité. Faites vos choix, " +
      "puis renvoyez votre message.",
  ],
  [
    new ConsentRefreshRequiredError("x"),
    "Votre message n'a pas été envoyé. Cette application a changé et a de nouveau besoin de vos choix de " +
      "confidentialité. Revoyez vos choix, puis renvoyez votre message.",
  ],
  [new ActSignatureError("x"), "Cette preuve n'a pas pu être vérifiée. Ne vous y fiez pas."],
  [
    new IDSideError("x"),
    "Votre message n'a pas été envoyé à cause d'un problème. Réessayez plus tard. Si cela continue, contactez " +
      "l'équipe qui gère cette application.",
  ],
];
for (const [error, fr] of FRENCH) {
  test(`${error.name} in French`, () => assert.equal(error.userMessage("fr"), fr));
}

test("a subclass of the caller's own inherits its parent's words", () => {
  class AppQuota extends QuotaExceededError {}
  class AppError extends IDSideError {}
  assert.equal(new AppQuota("x").userMessage(), new QuotaExceededError("x").userMessage());
  assert.equal(new AppError("x").userMessage(), new IDSideError("x").userMessage());
});

test("a French language tag is French", () => {
  const error = new QuotaExceededError("x");
  for (const locale of ["fr", "FR", "fr-FR", "fr-fr", "fr_CA", "Fr-be", "fr-", "fr_"]) {
    assert.equal(error.userMessage(locale), error.userMessage("fr"), locale);
  }
  assert.ok(error.userMessage("fr-FR").startsWith("Votre message n'a pas été envoyé."));
});

test("any other language is English", () => {
  const error = new QuotaExceededError("x");
  const others: unknown[] = ["en", "EN", "en-GB", "en_US", "de", "de-FR", "", "-fr", "_fr", " fr", "fr ", "french",
    "f", "fra", "fr;q=0.9", "constructor", "__proto__", "toString", null, 42, ["fr"], {}, new String("fr")];
  for (const locale of others) {
    assert.equal(error.userMessage(locale as string), error.userMessage(), String(locale));
  }
  assert.equal(error.userMessage(undefined), error.userMessage());
  assert.ok(error.userMessage().startsWith("Your message was not sent."));
});

for (const [name, cls] of classes) {
  test(`${name} answers without leaking`, () => {
    const error = instance(name, cls);
    assert.ok(error.message);
    for (const locale of ["en", "fr"]) {
      const said = error.userMessage(locale);
      assert.ok(said && said[0] === said[0].toUpperCase() && said.endsWith("."), said);
      for (const fragment of [...TRAP.split(" "), "zero_retention", "openai", "_", "HTTP", "("]) {
        assert.ok(!said.includes(fragment), `${name} ${locale} ${fragment}`);
      }
    }
  });
}

test("a real block says nothing of what it found", async () => {
  const card = "4111 1111" + " 1111 1111";
  const term = "Projet " + "Orion";
  const policy = {
    schema: 1,
    app_id: "app_medhelp",
    revision: 7,
    detectors: { credit_card: "block", email: "mask" },
    attachments: "allow",
    custom: [{ kind: "term", value: term, action: "block", label: "CODENAME" }],
  };
  const digest = contentPolicyDigest(policy);
  const state = new PolicyState(policy, { digest, engine: "1" }, digest, 0, 0);
  const sent: unknown[] = [];
  const cloud = {
    contentPolicy: async () => state,
    contentEvents: async () => {},
    authorize: async () => {
      throw new Error("a blocked call must not be authorized");
    },
  };
  const client = wrap(
    { chat: { completions: { create: async (body: { model: string; messages: unknown[] }) => sent.push(body) } } },
    { adapter: new GenericAdapter(loadDescriptors().get("openai")!), consentClient: cloud },
  );
  let caught: unknown;
  try {
    await client.chat.completions.create({
      model: "gpt-4o",
      messages: [{ role: "user", content: `Pay with ${card} for ${term}, marie@example.com` }],
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ContentBlockedError);
  assert.deepEqual(sent, []);
  assert.deepEqual({ ...caught.blocked }, { credit_card: 1, "custom:CODENAME": 1 });
  const windows = new Set<string>();
  for (const value of [card, term, "marie@example.com"]) {
    for (let i = 0; i + 4 <= value.length; i++) windows.add(value.slice(i, i + 4));
  }
  for (const locale of ["en", "fr"]) {
    const said = caught.userMessage(locale);
    assert.ok(!/\d/.test(said));
    assert.deepEqual([...windows].filter((window) => said.includes(window)), []);
    for (const fragment of ["codename", "custom", "credit_card", "orion", "@"]) {
      assert.ok(!said.toLowerCase().includes(fragment), fragment);
    }
  }
  assert.equal(
    caught.userMessage(),
    "Your message was not sent. It contains a bank card number and a term your organization has listed. Your " +
      "organization does not allow this content to be sent to an AI. Remove this information, then send your " +
      "message again.",
  );
});

test("an ancestry naming no class of the file falls back on the general words", () => {
  assert.equal(renderUserMessage([], "fr", {}), new IDSideError("x").userMessage("fr"));
  assert.equal(renderUserMessage(["SomeoneElsesError"], "en", {}), new IDSideError("x").userMessage());
});
