// Patents: https://sdk.idside.eu/patents
// This software may be covered by the patents and applications listed there.

/**
 * What an error says to the person who wrote the prompt.
 *
 * The words live in `user-messages.json`, bundled byte-identical in both SDKs,
 * so a chat built on either shows the same sentence for the same refusal. This
 * module only picks and assembles them. Its inputs are the error's class names,
 * a denial's `reason` and the rule ids a block reports, nothing else: never the
 * developer message, which may carry the cloud's detail, and never a value, so
 * nothing the prompt held can reach the sentence.
 *
 * Called from inside an error handler, it never throws: any locale it does not
 * know is English, and a block whose fields a caller changed is read as best it
 * can be. Every lookup is an own-property one, so `"constructor"` or
 * `"__proto__"` as a locale, a reason or a rule id is just an unknown value. The
 * file is read at load, so a package shipped without it fails on import, not in
 * the middle of a handler.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface Forms {
  one: string;
  other: string;
}

interface BlockedSentences {
  lead: string;
  found: string;
  why: string;
  and: string;
  remove: Record<string, string>;
}

interface UserMessages {
  locales: string[];
  default_locale: string;
  errors: Record<string, string>;
  denied_reasons: Record<string, string>;
  messages: Record<string, Record<string, string>>;
  content_blocked: {
    max_listed: number;
    phrases: Record<string, Record<string, Forms>>;
    rules: Record<string, Record<string, Forms>>;
  } & Record<string, BlockedSentences>;
}

const here = dirname(fileURLToPath(import.meta.url));
const DATA = JSON.parse(readFileSync(join(here, "user-messages.json"), "utf8")) as UserMessages;
const BLOCKED = DATA.content_blocked;
const CUSTOM_PREFIX = "custom:";
const SIZE_LIMIT = "size_limit";
const ATTACHMENTS = "attachments";

const own = (record: object, key: unknown): key is string =>
  typeof key === "string" && Object.prototype.hasOwnProperty.call(record, key);

/**
 * The language of a tag such as `"fr-FR"`: its first subtag, lowercased. What a
 * browser or an `Accept-Language` entry gives (`"fr-FR"`, `"fr_CA"`, `"FR"`) is
 * French; whatever else, a non-string included, is the default. Only ASCII
 * letters are lowercased, as Python does.
 */
function language(locale: unknown): string {
  if (typeof locale !== "string") return DATA.default_locale;
  const subtag = locale.split(/[-_]/, 1)[0];
  if (!/^[A-Za-z]+$/.test(subtag)) return DATA.default_locale;
  const lang = subtag.toLowerCase();
  return DATA.locales.includes(lang) ? lang : DATA.default_locale;
}

/** The message key of the nearest SDK class among `classNames`, most specific first. */
function messageKey(classNames: readonly string[]): string {
  for (const name of classNames) if (own(DATA.errors, name)) return DATA.errors[name];
  return "default";
}

/** A rule's count as a number; anything that is not one counts once. */
function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 1;
}

function phraseKey(rule: string): string {
  if (rule.startsWith(CUSTOM_PREFIX)) return "custom";
  return own(BLOCKED.rules, rule) ? rule : "other";
}

function phrase(key: string, total: number, lang: string): string {
  const forms = (own(BLOCKED.rules, key) ? BLOCKED.rules : BLOCKED.phrases)[key][lang];
  return total > 1 ? forms.other : forms.one;
}

function listed(items: readonly string[], conjunction: string): string {
  if (items.length === 1) return items[0];
  return `${items.slice(0, -1).join(", ")} ${conjunction} ${items[items.length - 1]}`;
}

function contentBlocked(blocked: unknown, lang: string): string {
  const rules: Record<string, unknown> = typeof blocked === "object" && blocked !== null ? (blocked as Record<string, unknown>) : {};
  if (own(rules, SIZE_LIMIT)) return DATA.messages.content_too_large[lang];
  const counts = new Map<string, number>();
  for (const rule of Object.keys(rules).sort((a, b) => (a < b ? -1 : 1))) {
    const key = phraseKey(rule);
    counts.set(key, (counts.get(key) ?? 0) + count(rules[rule]));
  }
  if (counts.size === 0) counts.set("other", 1);
  const keys = [...counts.keys()];
  let phrases = keys.map((key) => phrase(key, counts.get(key)!, lang));
  if (phrases.length > BLOCKED.max_listed) {
    phrases = [...phrases.slice(0, BLOCKED.max_listed - 1), phrase("others", 2, lang)];
  }
  const sentences = BLOCKED[lang];
  const remove = sentences.remove;
  let action: string;
  if (keys.length === 1 && keys[0] === ATTACHMENTS) {
    action = remove[counts.get(ATTACHMENTS)! > 1 ? "attachments_other" : "attachments_one"];
  } else if (counts.has(ATTACHMENTS)) {
    action = remove.mixed;
  } else if (keys.length === 1 && counts.get(keys[0])! <= 1) {
    action = remove.information_one;
  } else {
    action = remove.information_other;
  }
  const found = sentences.found.replace("{list}", () => listed(phrases, sentences.and));
  return [sentences.lead, found, sentences.why, action].join(" ");
}

/**
 * The sentence to show the person who wrote the prompt.
 *
 * `classNames` are the SDK classes in the error's ancestry, most specific first;
 * `reason` and `blocked` are read only when that ancestry names a denial or a
 * block.
 */
export function renderUserMessage(classNames: readonly string[], locale: unknown, fields: { reason?: unknown; blocked?: unknown }): string {
  const lang = language(locale);
  let key = messageKey(classNames);
  if (key === "content_blocked") return contentBlocked(fields.blocked, lang);
  if (key === "denied" && own(DATA.denied_reasons, fields.reason)) key = DATA.denied_reasons[fields.reason];
  return DATA.messages[key][lang];
}
