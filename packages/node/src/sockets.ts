// Patents: https://sdk.idside.eu/patents
// This software may be covered by the patents and applications listed there.

/**
 * Socket routes: the sessions a provider client opens outside its HTTP transport.
 *
 * The transport guard sits on the client's `fetch`, and every request the client
 * sends passes it. A WebSocket session does not. `openai` ships classes a client
 * is handed to — `OpenAIRealtimeWS`, `OpenAIRealtimeWebSocket` (both GA and
 * beta), `ResponsesWS`, `LiveWS`, `OpenAIRealtimeTranslationWS` — and
 * `@google/genai` puts `live.connect()` and `live.music.connect()` on the client
 * itself. Each opens a socket with `ws` or the runtime's `WebSocket`, reading
 * the client's base URL and key, and sends the prompt over it. The guard never
 * sees one, so before this module every such session left a wrapped client with
 * no authorization, no ACT token and no error.
 *
 * They are refused rather than wrapped. A session is many messages over one
 * connection, in both directions, for as long as it stays open: there is no
 * single request whose hash the cloud could authorize and a certificate could
 * name, and one token is good for one request. So a session has no call site,
 * and on a consent-enforced client it is not opened at all. Its traffic belongs
 * on a second, unwrapped client.
 *
 * Each route is closed where its library reads it, on this client instance only
 * — a client nobody wrapped, of the same class, in the same process, keeps every
 * route:
 *
 * - `openai`: `_buildWebSocketHeaders`, the client method that exists for one
 *   purpose — the headers of a WebSocket handshake. From `openai` 7.46.0 every
 *   one of those classes calls it before it dials (see `OPENAI_FLOOR`), the native-`WebSocket` variants included (they
 *   read the organization and project from it); no HTTP request does.
 * - `@google/genai`: `apiClient.getWebsocketBaseUrl()`, where both `live` and
 *   `live.music` read the address before they dial.
 * - `@mistralai/mistralai` puts no session on the client: its realtime classes
 *   are built from options, not from a client, which is building a client.
 *
 * One route needs more than that. `AzureOpenAI` handed to the native-`WebSocket`
 * class skips the header hook: `isAzure()` — `client instanceof AzureOpenAI`, in
 * the realtime modules and nowhere else in the library — sends it down a branch
 * that reads only what every HTTP request reads too. So a wrapped Azure client is
 * given, on the instance, a prototype of its own: a copy of `AzureOpenAI.prototype`
 * made on `OpenAI.prototype`. Every Azure method is still there, the same
 * functions (a `super` call is bound where the method was written, so it still
 * reaches `OpenAI`), and the HTTP path never asks `instanceof`; but
 * `instanceof AzureOpenAI` is now false, so the realtime classes take the
 * ordinary branch, which reads the header hook closed above. Only an instance
 * whose own prototype is `AzureOpenAI.prototype` is handled that way: a subclass
 * of it is refused rather than guessed at.
 *
 * A library is told by the names of its classes, and by its shape when they
 * cannot be read. A bundler that minifies `openai` renames `OpenAI` and keeps
 * every member, and `wrap()` still recognises such a client by its call sites:
 * told by name alone, it was wrapped with every session route open. So for the
 * library `wrap()` detected, the hook itself (`_buildWebSocketHeaders`, or
 * `apiClient.getWebsocketBaseUrl`) is enough. What a name alone decides cannot
 * be decided without it: an unnamed client whose own class does not define the
 * hook may be an `AzureOpenAI`, so it is refused.
 *
 * Every patch is read back, and each one pushes its reversal onto `undo`, so a
 * wrap that fails takes back exactly what it did. Like the guard, this module
 * logs nothing.
 */

import { UnenforcedCallError } from "./exceptions.ts";

/** Marker on a refusal, so a second `wrap()` neither stacks one nor owns it. */
const REFUSED: unique symbol = Symbol("idside.sockets.refused");

/**
 * The refusal, in the same words as the Python SDK's. A route is written to be
 * read inside a sentence (`wrap()` names the one it could not close), so it
 * takes its capital here, where it opens one.
 */
function message(route: string): string {
  return (
    `${route.charAt(0).toUpperCase()}${route.slice(1)} opens a WebSocket session from a consent-enforced client, so it was NOT opened. ` +
    "A session carries many messages and has no single request ID Side could authorize and prove, " +
    "so no call site can cover it, and the transport guard never sees it. Open sessions on a " +
    "second, UNWRAPPED client — there is no bypass option on a wrapped one."
  );
}

function refusal(route: string): () => never {
  const refused = (): never => {
    throw new UnenforcedCallError(message(route));
  };
  Object.defineProperty(refused, REFUSED, { value: true });
  return refused;
}

function isRefused(method: (...args: never[]) => unknown): boolean {
  return (method as unknown as Record<symbol, unknown>)[REFUSED] === true;
}

/** The constructor names along `value`'s prototype chain, nearest first. */
function lineage(value: object): string[] {
  const names: string[] = [];
  for (let prototype = Object.getPrototypeOf(value) as object | null; prototype !== null; ) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "constructor");
    if (descriptor && "value" in descriptor && typeof descriptor.value === "function") {
      names.push((descriptor.value as { name: string }).name);
    }
    prototype = Object.getPrototypeOf(prototype) as object | null;
  }
  return names;
}

/**
 * Put `refused` in place of the method `key` on the instance `owner`, read it
 * back, and record how to undo it. False when the write did not take.
 */
function shadow(owner: object, key: string, refused: () => never, undo: Array<() => void>): boolean {
  const previous = Object.getOwnPropertyDescriptor(owner, key);
  try {
    Object.defineProperty(owner, key, { value: refused, configurable: true, writable: true, enumerable: false });
  } catch {
    return false;
  }
  if (Object.getOwnPropertyDescriptor(owner, key)?.value !== refused) return false;
  undo.push(() => {
    try {
      if (previous === undefined) delete (owner as Record<string, unknown>)[key];
      else Object.defineProperty(owner, key, previous);
    } catch {
      // A hostile proxy can make a perfect rollback impossible; the wrap has
      // already been refused, and nothing claims coverage.
    }
  });
  return true;
}

/** Close one method route, or name it when it cannot be closed. */
function closeMethod(owner: unknown, key: string, route: string, undo: Array<() => void>): string | undefined {
  if (owner === null || typeof owner !== "object") return route;
  const current = (owner as Record<string, unknown>)[key];
  if (typeof current !== "function") return route;
  if (isRefused(current as () => unknown)) return undefined;
  return shadow(owner, key, refusal(route), undo) ? undefined : route;
}

/**
 * The oldest `openai` whose every WebSocket class reads the handshake hook.
 *
 * Checked on every release from 7.18.0 to 7.65.0: the hook exists from 7.18.0,
 * but from 7.18.0 to 7.45.1 the Realtime classes (`OpenAIRealtimeWS`,
 * `OpenAIRealtimeWebSocket`, GA and beta, Azure included) do not read it, so
 * closing the hook left their sessions open — and nothing else on the instance
 * tells those releases apart from 7.46.0. From 4.79.0 to 7.17.0 every WebSocket
 * class reads only what HTTP reads. So the release is read off the client
 * (`getUserAgent()`, "OpenAI/JS 7.46.0") and anything older, or unreadable, is
 * refused. A pre-release counts as below its own release (semver), so
 * `7.46.0-beta.1` is refused: nothing says it already carries the change.
 */
const OPENAI_FLOOR = [7, 46, 0] as const;

const OLD_OPENAI =
  "the Realtime classes of this `openai` release, which do not read the handshake hook the SDK closes " +
  "(upgrade `openai` to 7.46.0 or later)";

/** Whether `client` reports an `openai` release at or above the floor. */
function atFloor(client: object): boolean {
  let agent: unknown;
  try {
    agent = (client as { getUserAgent?: () => unknown }).getUserAgent?.();
  } catch {
    return false;
  }
  const parts =
    typeof agent === "string"
      ? /\/JS (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(agent)
      : null;
  if (parts === null) return false;
  const release = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  for (const [index, floor] of OPENAI_FLOOR.entries()) {
    if (release[index] !== floor) return (release[index] as number) > floor;
  }
  return parts[4] === undefined; // the floor itself: its pre-releases are below it
}

/** Marker on the prototype `detachAzure()` gives a client, so a second wrap leaves it be. */
const DETACHED: unique symbol = Symbol("idside.sockets.azure-detached");

const AZURE_ROUTE =
  "Azure OpenAI's Realtime route over the native WebSocket (`OpenAIRealtimeWebSocket`), which reads " +
  "the header hook only for a client that is not `instanceof AzureOpenAI`";

/**
 * Take `AzureOpenAI.prototype` out of this one instance's prototype chain,
 * keeping every one of its methods, so the realtime classes stop treating the
 * client as Azure and read the header hook. Undone by `undo`.
 */
function detachAzure(client: object, undo: Array<() => void>): string | undefined {
  const own = Object.getPrototypeOf(client) as object;
  if (Object.hasOwn(own, DETACHED)) return undefined;
  const ctor = Object.getOwnPropertyDescriptor(own, "constructor")?.value as { name?: unknown } | undefined;
  if (ctor?.name !== "AzureOpenAI") return AZURE_ROUTE;
  const detached = Object.create(Object.getPrototypeOf(own) as object, Object.getOwnPropertyDescriptors(own)) as object;
  Object.defineProperty(detached, DETACHED, { value: true });
  if (!Reflect.setPrototypeOf(client, detached) || Object.getPrototypeOf(client) !== detached) return AZURE_ROUTE;
  undo.push(() => {
    Reflect.setPrototypeOf(client, own);
  });
  return undefined;
}

/**
 * Refuse the session a Gemini NextGen surface opens with `connect()`.
 *
 * `interactions.connect()` (`@google/genai` 3.6) opens a Live Interaction over
 * a WebSocket, or over WebRTC when given a peer connection factory, and the
 * WebRTC offer goes out on the raw `fetch` (`getFetch()`), outside every
 * transport the net guards. Refused at the entry, for both transports, on
 * each surface instance `guard.ts` hands out. False when the write did not
 * take; a surface with no `connect` has nothing to refuse.
 */
export function refuseSurfaceSession(surface: object, undo: Array<() => void> = []): boolean {
  const current = (surface as Record<string, unknown>).connect;
  if (typeof current !== "function" || isRefused(current as () => unknown)) return true;
  return shadow(surface, "connect", refusal("`interactions.connect()` (a Live Interaction, over WebSocket or WebRTC)"), undo);
}

/** The descriptors' names for the two libraries that put a session on a client. */
const OPENAI_LIBRARY = "openai";
const GENAI_LIBRARY = "google.genai";

const HOOK = "_buildWebSocketHeaders";

const UNNAMED_SUBCLASS =
  "the Realtime route of a client whose class names cannot be read (a bundler minified them): its own class " +
  "does not define the handshake hook, so it may be an `AzureOpenAI`, whose native-WebSocket route needs a " +
  "closure of its own, and nothing tells the two apart (keep the class names when bundling `openai`, or " +
  "wrap a plain `OpenAI` client)";

/** Whether the class `client` was built from is the one that defines the hook. */
function definesHook(client: object): boolean {
  const own = Object.getPrototypeOf(client) as object | null;
  return own !== null && Object.hasOwn(own, HOOK);
}

function hasAddressMethod(apiClient: unknown): boolean {
  return (
    apiClient !== null &&
    typeof apiClient === "object" &&
    typeof (apiClient as { getWebsocketBaseUrl?: unknown }).getWebsocketBaseUrl === "function"
  );
}

/**
 * Refuse every WebSocket session `client` can open, on this instance.
 *
 * `library` is the client library `wrap()` detected (a descriptor's
 * `clientModule`). It is what lets a client be told by its shape when its class
 * names say nothing, and what keeps that reading off another library's client.
 *
 * Returns `undefined` when every route is closed, or when the client belongs to
 * no library that opens one; otherwise a description of the route left open,
 * and `wrap()` refuses the client and runs `undo`.
 */
export function closeSessions(client: object, undo: Array<() => void>, library?: string): string | undefined {
  const chain = lineage(client);
  const named = chain.includes("OpenAI");
  if (named || library === OPENAI_LIBRARY) {
    const hook = (client as Record<string, unknown>)[HOOK];
    if (named || typeof hook === "function") {
      if (!atFloor(client)) return OLD_OPENAI;
      if (chain.includes("AzureOpenAI")) {
        const open = detachAzure(client, undo);
        if (open !== undefined) return open;
      } else if (!named && !definesHook(client)) {
        return UNNAMED_SUBCLASS;
      }
      // A release at the floor that has no hook is not one this SDK knows.
      if (typeof hook !== "function") return OLD_OPENAI;
      return closeMethod(client, HOOK, "a Realtime, Responses or Live WebSocket class", undo);
    }
  }
  const apiClient = Object.getOwnPropertyDescriptor(client, "apiClient")?.value as unknown;
  if (chain.includes("GoogleGenAI") || (library === GENAI_LIBRARY && hasAddressMethod(apiClient))) {
    return closeMethod(apiClient, "getWebsocketBaseUrl", "a Gemini WebSocket session (`live.connect()` and every route reading its address)", undo);
  }
  return undefined;
}
