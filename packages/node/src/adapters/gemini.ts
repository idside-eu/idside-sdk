// Patents: https://sdk.idside.eu/patents
// This software may be covered by the patents and applications listed there.

/**
 * Built-in adapter for Google's `@google/genai` client.
 *
 * `models.generateContent` takes a single `{ model, contents, config }` object
 * and no free-form kwargs, so — unlike openai/anthropic/mistral — there is no
 * second options argument to carry per-request headers. Headers are supported
 * only nested as `config.httpOptions.headers`. This adapter merges the
 * cloud-forced params into `config` and carries the ACT token in
 * `config.httpOptions.headers`, without mutating the caller's objects.
 */

import { GenericAdapter, dropPath, filterProtected, isPlainObject, mergeHeaders } from "./base.ts";
import { GEMINI_CONFIG_FIELDS } from "./callOptions.ts";
import { ConsentTokenError } from "../exceptions.ts";

/**
 * The first `@google/genai` release that carries each declarable parameter.
 *
 * `store` leaves in the request body from 2.31.0. Checked on 2.22.0, 2.30.0,
 * 2.31.0, 3.1.0 and 3.6.1: from 2.22.0 to 2.30.0 the library converts `config`
 * by allowlist and drops `store` without an error, so the call would go out
 * without it under a proof that says it was forced. The release is not
 * exported; the one place it shows is the `User-Agent` the library writes
 * itself (`google-genai-sdk/3.6.1 gl-node/v24.15.0`), the way `sockets.ts`
 * reads `openai`'s. Anything older or unreadable carries nothing. A
 * pre-release counts as below its own release (semver): nothing says it
 * already carries the change.
 */
const GENAI_FLOORS: Readonly<Record<string, readonly [number, number, number]>> = {
  store: [2, 31, 0],
};

const GENAI_AGENT = /^google-genai-sdk\/(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?(?: |$)/;

/** The release `client`'s library reports, with its pre-release flag, or undefined. */
function genaiRelease(apiClient: Record<string, unknown>): [number[], boolean] | undefined {
  let agent: unknown;
  try {
    const headers = (apiClient.getDefaultHeaders as () => unknown).call(apiClient);
    agent = (headers as Record<string, unknown>)["User-Agent"];
  } catch {
    return undefined;
  }
  const parts = typeof agent === "string" ? GENAI_AGENT.exec(agent) : null;
  if (parts === null) return undefined;
  return [[Number(parts[1]), Number(parts[2]), Number(parts[3])], parts[4] !== undefined];
}

function atFloor([release, preRelease]: [number[], boolean], floor: readonly number[]): boolean {
  for (const [index, wanted] of floor.entries()) {
    if (release[index] !== wanted) return (release[index] as number) > wanted;
  }
  return !preRelease; // the floor itself: its pre-releases are below it
}

/**
 * The `apiClient` a `GoogleGenAI` holds, read as an own data property — the
 * way `sockets.ts` reaches it, so a subclass or a class a bundler renamed is
 * read alike and no accessor runs — or undefined.
 */
function apiClientOf(client: object): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = Object.getOwnPropertyDescriptor(client, "apiClient")?.value;
  } catch {
    return undefined;
  }
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

/** Whether the client plainly talks to the Gemini Developer API: `isVertexAI()` is exactly `false`. */
function developerApi(apiClient: Record<string, unknown>): boolean {
  try {
    return (apiClient.isVertexAI as () => unknown).call(apiClient) === false;
  } catch {
    return false;
  }
}

function asDict(value: unknown, what: string): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (isPlainObject(value)) return { ...value };
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof value === "object" && typeof toJSON === "function") {
    const dumped = (value as { toJSON(): unknown }).toJSON();
    if (isPlainObject(dumped)) return { ...dumped };
  }
  throw new ConsentTokenError(
    `Cannot enforce consent on this Gemini call: ${what} is neither a plain object nor exposes toJSON().`,
  );
}

export class GeminiAdapter extends GenericAdapter {
  /**
   * The declarable parameters this client's config can carry.
   *
   * `store` reaches Google as `config.store` on the Developer API only (Vertex
   * AI mode refuses it), and only from the release that sends it. Both are read
   * off the client's `apiClient`; nothing a developer passes to `wrap()`
   * changes the answer.
   */
  carriableParams(client: object): ReadonlySet<string> {
    const apiClient = apiClientOf(client);
    if (apiClient === undefined || !developerApi(apiClient)) return new Set();
    const release = genaiRelease(apiClient);
    if (release === undefined) return new Set();
    const carried = new Set<string>();
    for (const site of this.descriptor.callSites) {
      for (const name of site.declarableParams) {
        const floor = Object.hasOwn(GENAI_FLOORS, name) ? GENAI_FLOORS[name] : undefined;
        if (floor !== undefined && atFloor(release, floor)) carried.add(name);
      }
    }
    return carried;
  }

  /**
   * What is hashed, and cleaned: the call without the config fields that are
   * not request data.
   *
   * `config.abortSignal` is how a Gemini call is cancelled. It never leaves the
   * process, and it cannot be canonicalized: it used to make every call that
   * passed one throw `ConsentTokenError`. So no existing hash moves. Left out
   * here rather than in the hash alone, so that prompt cleaning, which reads
   * the same object, does not meet it either.
   */
  override requestPayload(params: Record<string, unknown>): Record<string, unknown> {
    let hashed = params;
    for (const [field, role] of Object.entries(GEMINI_CONFIG_FIELDS)) {
      if (role === "unhashed") hashed = dropPath(hashed, ["config", field]);
    }
    return super.requestPayload(hashed);
  }

  /**
   * `credentialHeaders` travels in the same nested header map, for completeness:
   * @google/genai reads no header that selects a project, so Gemini routing
   * means a second client rather than a header, and this stays empty in practice.
   */
  override buildEnforcedArgs(
    args: unknown[],
    paramsForced: Record<string, unknown>,
    token: string,
    credentialHeaders?: Record<string, string>,
  ): unknown[] {
    const [body, ...tail] = args;
    const out: Record<string, unknown> = { ...(isPlainObject(body) ? body : {}) };
    const safe = filterProtected(paramsForced, this.protectedParams);

    const config = asDict(out.config, "config");
    Object.assign(config, safe);
    // After the hash, never in it: @google/genai 3.x follows a CONTINUATION
    // finish by resending the request under the same token, and one token
    // proves one request. An explicit `true` never gets here (callOptions.ts);
    // a library older than the switch ignores the key.
    config.automaticContinuation = false;

    const httpOptions = asDict(config.httpOptions, "config.httpOptions");
    const injectedHeaders: Record<string, unknown> = { [this.descriptor.tokenHeader]: token };
    if (credentialHeaders) Object.assign(injectedHeaders, credentialHeaders);
    httpOptions.headers = mergeHeaders(httpOptions.headers, injectedHeaders);
    config.httpOptions = httpOptions;
    out.config = config;

    return [out, ...tail];
  }
}
