import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import tls from "node:tls";
import OpenAI, { AzureOpenAI } from "openai";
import { OpenAIRealtimeWS } from "openai/realtime/ws";
import { OpenAIRealtimeWebSocket } from "openai/realtime/websocket";
import { OpenAIRealtimeWS as BetaRealtimeWS } from "openai/beta/realtime/ws";
import { OpenAIRealtimeWebSocket as BetaRealtimeWebSocket } from "openai/beta/realtime/websocket";
import { OpenAIRealtimeTranslationWS } from "openai/realtime/translations/ws";
import { ResponsesWS } from "openai/resources/responses/ws";
import { ResponsesWS as BetaResponsesWS } from "openai/resources/beta/responses/ws";
import { LiveWS } from "openai/resources/live/ws";
import { ForksWS } from "openai/resources/live/forks/ws";
import { SidebandWS } from "openai/resources/live/sideband/ws";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI, InteractionWebRTCTransport } from "@google/genai";
import { HTTPClient, Mistral } from "@mistralai/mistralai";
import { wrap } from "../src/consent.ts";
import { UnenforcedCallError, UnsupportedProviderError } from "../src/exceptions.ts";

const SETUP_FR =
  "Votre message n'a pas été envoyé. Un réglage technique de cette application manque ou est incorrect. " +
  "Contactez l'équipe qui la gère.";
import type { ConsentClient, ConsentDecision } from "../src/transport.ts";
import { closeSessions } from "../src/sockets.ts";
import { selfSignedCertificate } from "./selfSignedCertificate.ts";

// Socket routes: the sessions a provider client opens outside its HTTP
// transport. Each opens a socket with `ws` or the runtime's own `WebSocket`,
// reading the client's base URL and key, and never sends through the `fetch`
// the transport guard watches. A session carries many messages and no single
// request whose hash could be authorized and proved, so no call site can cover
// one: on a wrapped client every such route is refused before a connection is
// attempted, and the same route on an UNWRAPPED client still works.
//
// Every test runs against a real WebSocket server on 127.0.0.1 and reads what
// it received. The unwrapped twin of each route is what proves the server
// would have seen the prompt; the wrapped client must leave it nothing at all.

// `ws` is a development dependency and ships no types; the little of it used
// here is typed where it is used.
interface ServerSocket {
  on(event: "message", listener: (data: { toString(): string }) => void): void;
  on(event: "error", listener: () => void): void;
  send(data: string): void;
}
const { WebSocketServer } = createRequire(import.meta.url)("ws") as {
  WebSocketServer: new (options: { server: HttpServer }) => {
    on(event: "connection", listener: (socket: ServerSocket, request: { url?: string }) => void): void;
  };
};

const MARKER = "a-private-sentence-7f3a";
const EVENT = {
  type: "conversation.item.create",
  item: { type: "message", role: "user", content: [{ type: "input_text", text: MARKER }] },
} as const;
const RESPONSE_EVENT = { type: "response.create", model: "gpt-5", input: MARKER } as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── the cloud ────────────────────────────────────────────────────────────────

function cloud(): ConsentClient & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    async authorize(request): Promise<ConsentDecision> {
      calls.push(request);
      return {
        consentState: {},
        paramsForced: {},
        actToken: `act.test.${calls.length}`,
        source: "default_policy",
        legalBasis: "legitimate_interest",
        binding: "api_key",
        constraints: {},
      };
    },
  };
}

// ── the servers ──────────────────────────────────────────────────────────────

interface Received {
  readonly path: string;
  readonly frames: string[];
}

class LocalServer {
  readonly connections: Received[] = [];
  base = "";
  readonly http: HttpServer;

  constructor(http: HttpServer) {
    this.http = http;
    new WebSocketServer({ server: http }).on("connection", (socket, request) => {
      const path = new URL(request.url ?? "/", "http://x").pathname;
      const record: Received = { path, frames: [] };
      this.connections.push(record);
      socket.on("message", (data) => {
        const text = data.toString();
        record.frames.push(text);
        if (path.includes("BidiGenerate") && text.includes('"setup"')) socket.send(JSON.stringify({ setupComplete: {} }));
      });
      socket.on("error", () => {});
    });
  }

  async listen(scheme: "http" | "https"): Promise<void> {
    await new Promise<void>((resolve) => this.http.listen(0, "127.0.0.1", resolve));
    this.base = `${scheme}://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }

  sawMarker(): boolean {
    return this.connections.some((c) => c.frames.some((frame) => frame.includes(MARKER)));
  }

  async waitForMarker(ms = 3000): Promise<boolean> {
    for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(20)) {
      if (this.sawMarker()) return true;
    }
    return false;
  }
}

const certificate = selfSignedCertificate();
const tlsServer = new LocalServer(createHttpsServer({ cert: certificate.cert, key: certificate.key }));
const plainServer = new LocalServer(createHttpServer());
const defaultAuthorities = tls.getCACertificates("default");

before(async () => {
  // Several routes dial wss:// whatever the base URL says. Trusting the local
  // certificate process-wide reaches both `ws` and the runtime's WebSocket.
  tls.setDefaultCACertificates([...defaultAuthorities, certificate.cert]);
  await tlsServer.listen("https");
  await plainServer.listen("http");
});

after(() => {
  tls.setDefaultCACertificates(defaultAuthorities);
  tlsServer.http.close();
  plainServer.http.close();
  tlsServer.http.closeAllConnections();
  plainServer.http.closeAllConnections();
});

// ── the clients and routes ───────────────────────────────────────────────────

const openai = (base: string) => new OpenAI({ apiKey: "sk-test-default", baseURL: `${base}/v1`, maxRetries: 0 }); // pragma: allowlist secret
const azure = (base: string) =>
  new AzureOpenAI({
    apiKey: "azure-test-key", // pragma: allowlist secret
    endpoint: base,
    apiVersion: "2025-04-01-preview",
    deployment: "gpt-realtime",
    maxRetries: 0,
  });
const gemini = (base: string) => new GoogleGenAI({ apiKey: "AIza-test-default", httpOptions: { baseUrl: base } }); // pragma: allowlist secret

type Socketed = { on?: (event: never, listener: never) => unknown; close?: () => unknown };

/** Wait until a realtime class's socket is open, whichever kind of socket it holds. */
function opened(socket: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = socket as {
      once?: (e: string, l: (...a: unknown[]) => void) => void;
      addEventListener?: (e: string, l: (...a: unknown[]) => void, o?: unknown) => void;
    };
    if (typeof s.once === "function") {
      s.once("open", () => resolve());
      s.once("error", (error) => reject(error));
    } else {
      s.addEventListener?.("open", () => resolve(), { once: true });
      s.addEventListener?.("error", () => reject(new Error("socket error")), { once: true });
    }
  });
}

async function realtime(make: () => Promise<{ socket: unknown; send: (e: never) => void } & Socketed>): Promise<void> {
  const session = await make();
  session.on?.("error" as never, (() => {}) as never);
  await opened(session.socket);
  session.send(EVENT as never);
  await sleep(50);
  session.close?.();
}

async function queued(session: { send: (e: never) => void } & Socketed, event: unknown): Promise<void> {
  session.on?.("error" as never, (() => {}) as never);
  session.send(event as never);
  await sleep(300);
  session.close?.();
}

interface Route {
  readonly make: (base: string) => object;
  readonly use: (client: never) => Promise<void>;
  readonly tls: boolean;
}

const ROUTES: Record<string, Route> = {
  "openai OpenAIRealtimeWS.create": {
    make: openai,
    tls: true,
    use: (c: OpenAI) => realtime(() => OpenAIRealtimeWS.create(c, { model: "gpt-realtime" })),
  },
  "openai new OpenAIRealtimeWS": {
    make: openai,
    tls: true,
    use: (c: OpenAI) => realtime(async () => new OpenAIRealtimeWS({ model: "gpt-realtime" }, c)),
  },
  "openai OpenAIRealtimeWebSocket.create (native WebSocket)": {
    make: openai,
    tls: true,
    use: (c: OpenAI) => realtime(() => OpenAIRealtimeWebSocket.create(c, { model: "gpt-realtime" })),
  },
  "openai new OpenAIRealtimeWebSocket (native WebSocket)": {
    make: openai,
    tls: true,
    use: (c: OpenAI) => realtime(async () => new OpenAIRealtimeWebSocket({ model: "gpt-realtime" }, c)),
  },
  "openai beta OpenAIRealtimeWS.create": {
    make: openai,
    tls: true,
    use: (c: OpenAI) => realtime(() => BetaRealtimeWS.create(c, { model: "gpt-realtime" })),
  },
  "openai beta OpenAIRealtimeWebSocket.create (native WebSocket)": {
    make: openai,
    tls: true,
    use: (c: OpenAI) => realtime(() => BetaRealtimeWebSocket.create(c, { model: "gpt-realtime" })),
  },
  "openai OpenAIRealtimeTranslationWS.create": {
    make: openai,
    tls: true,
    use: async (c: OpenAI) => {
      const session = await OpenAIRealtimeTranslationWS.create(c, { model: "gpt-realtime-translate" });
      await sleep(200);
      await queued(session as never, { type: "session.update", session: { instructions: MARKER } });
    },
  },
  "openai new ResponsesWS": {
    make: openai,
    tls: false,
    use: async (c: OpenAI) => queued(new ResponsesWS(c) as never, RESPONSE_EVENT),
  },
  "openai new beta ResponsesWS": {
    make: openai,
    tls: false,
    use: async (c: OpenAI) => queued(new BetaResponsesWS(c) as never, RESPONSE_EVENT),
  },
  "openai new LiveWS": { make: openai, tls: false, use: async (c: OpenAI) => queued(new LiveWS(c) as never, EVENT) },
  "openai new ForksWS": {
    make: openai,
    tls: false,
    use: async (c: OpenAI) => queued(new ForksWS(c, { session_id: "sess_1" } as never) as never, EVENT),
  },
  "openai new SidebandWS": {
    make: openai,
    tls: false,
    use: async (c: OpenAI) => queued(new SidebandWS(c, { session_id: "sess_1" } as never) as never, EVENT),
  },
  "openai withOptions() handed to ResponsesWS": {
    make: openai,
    tls: false,
    use: async (c: OpenAI) => queued(new ResponsesWS(c.withOptions({ timeout: 5_000 })) as never, RESPONSE_EVENT),
  },
  "openai withOptions() handed to OpenAIRealtimeWS": {
    make: openai,
    tls: true,
    use: (c: OpenAI) => realtime(() => OpenAIRealtimeWS.create(c.withOptions({ timeout: 5_000 }), { model: "gpt-realtime" })),
  },
  "azure OpenAIRealtimeWebSocket.create (native WebSocket)": {
    make: azure,
    tls: true,
    use: (c: AzureOpenAI) => realtime(() => OpenAIRealtimeWebSocket.create(c, { model: "gpt-realtime" })),
  },
  "azure new OpenAIRealtimeWebSocket (native WebSocket)": {
    make: azure,
    tls: true,
    use: (c: AzureOpenAI) => realtime(async () => new OpenAIRealtimeWebSocket({ model: "gpt-realtime" }, c)),
  },
  "azure OpenAIRealtimeWebSocket.azure (native WebSocket)": {
    make: azure,
    tls: true,
    use: (c: AzureOpenAI) => realtime(() => OpenAIRealtimeWebSocket.azure(c, { deploymentName: "gpt-realtime" })),
  },
  "azure beta OpenAIRealtimeWebSocket.create (native WebSocket)": {
    make: azure,
    tls: true,
    use: (c: AzureOpenAI) => realtime(() => BetaRealtimeWebSocket.create(c, { model: "gpt-realtime" })),
  },
  "azure beta OpenAIRealtimeWebSocket.azure (native WebSocket)": {
    make: azure,
    tls: true,
    use: (c: AzureOpenAI) => realtime(() => BetaRealtimeWebSocket.azure(c, { deploymentName: "gpt-realtime" })),
  },
  "azure OpenAIRealtimeWS.azure": {
    make: azure,
    tls: true,
    use: (c: AzureOpenAI) => realtime(() => OpenAIRealtimeWS.azure(c, { deploymentName: "gpt-realtime" })),
  },
  "azure withOptions() handed to OpenAIRealtimeWebSocket": {
    make: azure,
    tls: true,
    use: (c: AzureOpenAI) =>
      realtime(() => OpenAIRealtimeWebSocket.create(c.withOptions({ timeout: 5_000 }), { model: "gpt-realtime" })),
  },
  "gemini live.connect": {
    make: gemini,
    tls: false,
    use: async (c: GoogleGenAI) => {
      const session = await c.live.connect({
        model: "gemini-live-2.5-flash",
        config: { responseModalities: ["TEXT" as never] },
        callbacks: { onmessage() {}, onerror() {} },
      });
      await sleep(100);
      session.sendClientContent({ turns: [{ role: "user", parts: [{ text: MARKER }] }], turnComplete: true });
      await sleep(100);
      session.close();
    },
  },
  "gemini interactions.connect (WebSocket)": {
    make: gemini,
    tls: false,
    use: async (c: GoogleGenAI) => {
      const connection = await c.interactions.connect("int_1", {});
      await connection.send(MARKER);
      await sleep(100);
      (connection as unknown as { detach?: () => void }).detach?.();
    },
  },
  "gemini live.music.connect": {
    make: gemini,
    tls: false,
    use: async (c: GoogleGenAI) => {
      const session = await c.live.music.connect({
        model: "models/lyria-realtime-exp",
        callbacks: { onmessage() {}, onerror() {} },
      });
      await sleep(100);
      await session.setWeightedPrompts({ weightedPrompts: [{ text: MARKER, weight: 1 }] });
      await sleep(100);
      session.close();
    },
  },
};

// ── the refusal ──────────────────────────────────────────────────────────────

for (const [name, route] of Object.entries(ROUTES)) {
  test(`${name}: refused on a wrapped client, untouched on an unwrapped one`, async () => {
    const server = route.tls ? tlsServer : plainServer;
    server.connections.length = 0;
    const cc = cloud();
    const wrapped = wrap(route.make(server.base), { consentClient: cc });

    await assert.rejects(
      route.use(wrapped as never),
      (error: unknown) =>
        error instanceof UnenforcedCallError &&
        /unwrapped/i.test(error.message) &&
        error.message.includes("session") &&
        // What a chat shows the person: a setting of the app, nothing of the route.
        error.userMessage("fr-FR") === SETUP_FR,
    );
    await sleep(100); // anything sent would have reached the server by now
    assert.deepEqual(server.connections, [], "the wrapped client opened a session");
    assert.equal(cc.calls.length, 0, "a session is never authorized");

    // The same route on a client nobody wrapped: no global patch.
    await route.use(route.make(server.base) as never);
    assert.ok(await server.waitForMarker(), "the unwrapped twin did not get through");
  });
}

test("an unwrapped client of the same class keeps its own handshake headers", () => {
  const wrapped = wrap(openai("http://127.0.0.1:9"), { consentClient: cloud() });
  const plain = openai("http://127.0.0.1:9");
  assert.ok(Object.hasOwn(wrapped, "_buildWebSocketHeaders"));
  assert.ok(!Object.hasOwn(plain, "_buildWebSocketHeaders"));
  assert.doesNotThrow(() => (plain as unknown as { _buildWebSocketHeaders: (h: object) => object })._buildWebSocketHeaders({}));
});

test("wrapping twice closes once", () => {
  const raw = openai("http://127.0.0.1:9");
  const first = wrap(raw, { consentClient: cloud() }) as unknown as Record<string, unknown>;
  const refusal = first._buildWebSocketHeaders;
  const second = wrap(raw, { consentClient: cloud() }) as unknown as Record<string, unknown>;
  assert.equal(second._buildWebSocketHeaders, refusal);
});

test("a client named in credentials has its sessions refused too", async () => {
  const routed = openai("http://127.0.0.1:9");
  wrap(openai("http://127.0.0.1:9"), { consentClient: cloud(), credentials: { zero_retention: routed } });
  await assert.rejects(
    OpenAIRealtimeWS.create(routed, { model: "gpt-realtime" }) as Promise<unknown>,
    UnenforcedCallError,
  );
});

test("an openai client without the handshake hook is refused, and nothing stays patched", () => {
  const raw = openai("http://127.0.0.1:9");
  const fetchBefore = (raw as unknown as Record<string, unknown>).fetch;
  Object.defineProperty(raw, "_buildWebSocketHeaders", { value: undefined, configurable: true, writable: true });
  assert.throws(
    () => wrap(raw, { consentClient: cloud() }),
    (error: unknown) =>
      error instanceof UnsupportedProviderError &&
      error.message.includes("upgrade `openai` to 7.46.0 or later") &&
      error.userMessage("fr") === SETUP_FR,
  );
  assert.equal((raw as unknown as Record<string, unknown>)._buildWebSocketHeaders, undefined);
  assert.equal((raw as unknown as Record<string, unknown>).fetch, fetchBefore, "the transport guard was left installed");
});

test("a sealed address method is a route left open: the wrap is refused and undone", () => {
  const raw = gemini("http://127.0.0.1:9");
  const apiClient = (raw as unknown as { apiClient: Record<string, unknown> }).apiClient;
  const apiCallBefore = apiClient.apiCall;
  const sealed = apiClient.getWebsocketBaseUrl;
  Object.defineProperty(apiClient, "getWebsocketBaseUrl", { value: sealed, configurable: false, writable: false });
  assert.throws(
    () => wrap(raw, { consentClient: cloud() }),
    (error: unknown) => error instanceof UnsupportedProviderError && error.message.includes("live.connect"),
  );
  assert.equal(apiClient.apiCall, apiCallBefore, "the transport guard was left installed");
});

test("a routed client whose route stays open undoes the whole wrap", () => {
  const raw = openai("http://127.0.0.1:9");
  const routed = openai("http://127.0.0.1:9");
  Object.defineProperty(routed, "_buildWebSocketHeaders", { value: undefined, configurable: true, writable: true });
  assert.throws(
    () => wrap(raw, { consentClient: cloud(), credentials: { zero_retention: routed } }),
    (error: unknown) => error instanceof UnsupportedProviderError && error.message.includes("credential 'zero_retention'"),
  );
  assert.ok(!Object.hasOwn(raw, "_buildWebSocketHeaders"), "the wrapped client kept its refusal");
});

test("a handshake hook the developer set on the instance is put back by a failed wrap", () => {
  const own = () => ({});
  const raw = openai("http://127.0.0.1:9");
  Object.defineProperty(raw, "_buildWebSocketHeaders", { value: own, configurable: true, writable: true });
  const routed = openai("http://127.0.0.1:9");
  Object.defineProperty(routed, "_buildWebSocketHeaders", { value: undefined, configurable: true, writable: true });
  assert.throws(() => wrap(raw, { consentClient: cloud(), credentials: { zero_retention: routed } }), UnsupportedProviderError);
  assert.equal((raw as unknown as Record<string, unknown>)._buildWebSocketHeaders, own);
});

test("a rollback a frozen client will not take is survived, and the wrap still refused", () => {
  const raw = openai("http://127.0.0.1:9");
  const routed = openai("http://127.0.0.1:9");
  // Reading the routed client's hook freezes the wrapped one, after its own
  // refusal was put in place: the undo of that refusal then cannot be applied.
  Object.defineProperty(routed, "_buildWebSocketHeaders", {
    configurable: true,
    get() {
      Object.freeze(raw);
      return undefined;
    },
  });
  assert.throws(() => wrap(raw, { consentClient: cloud(), credentials: { zero_retention: routed } }), UnsupportedProviderError);
});

test("a library with no session on its client has nothing closed", () => {
  const anthropic = new Anthropic({ apiKey: "sk-ant-test", baseURL: "http://127.0.0.1:9" }); // pragma: allowlist secret
  const mistral = new Mistral({ apiKey: "mk-test", serverURL: "http://127.0.0.1:9", httpClient: new HTTPClient() }); // pragma: allowlist secret
  for (const client of [anthropic, mistral]) {
    const before = new Set(Reflect.ownKeys(client));
    wrap(client, { consentClient: cloud() });
    const added = Reflect.ownKeys(client).filter((k) => !before.has(k) && /WebSocket/i.test(String(k)));
    assert.deepEqual(added, []);
  }
});

// ── Azure: detached from AzureOpenAI.prototype, its HTTP calls unchanged ─────

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function azureWire(): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    sent.push({ method: init?.method ?? "GET", url, headers, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(
      JSON.stringify({
        id: "c",
        object: "chat.completion",
        created: 0,
        model: "gpt-4o",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { fetch: impl as typeof fetch, sent };
}

function azureOver(wire: { fetch: typeof fetch }): AzureOpenAI {
  return new AzureOpenAI({
    apiKey: "azure-test-key", // pragma: allowlist secret
    endpoint: "https://medhelp.openai.azure.com",
    apiVersion: "2024-10-21",
    deployment: "gpt-4o-deploy",
    fetch: wire.fetch,
    maxRetries: 0,
  });
}

test("azure: a wrapped client sends exactly what an unwrapped one sends, plus its token", async () => {
  const plainWire = azureWire();
  const wrappedWire = azureWire();
  const call = { model: "gpt-4o", messages: [{ role: "user" as const, content: "hi" }] };
  const plain = azureOver(plainWire);
  await plain.chat.completions.create(call);
  await plain.chat.completions.create(call);
  const wrapped = wrap(azureOver(wrappedWire), { consentClient: cloud() });
  await wrapped.chat.completions.create(call);
  await wrapped.withOptions({ timeout: 5_000 }).chat.completions.create(call);

  // Headers that differ between two calls of the SAME unwrapped client are per
  // request (an idempotency key, a retry count) and are left out of the comparison.
  const [first, second] = plainWire.sent as [Sent, Sent];
  const varying = new Set(Object.keys(first.headers).filter((k) => first.headers[k] !== second.headers[k]));
  const stable = (sent: Sent) => ({
    method: sent.method,
    url: sent.url,
    body: sent.body,
    headers: Object.fromEntries(
      Object.entries(sent.headers).filter(([k]) => !varying.has(k) && k !== "x-ai-consent-token"),
    ),
  });
  for (const sent of wrappedWire.sent) {
    assert.deepEqual(stable(sent), stable(first));
    assert.match(sent.headers["x-ai-consent-token"] ?? "", /^act\.test\./);
  }
  assert.match(first.url, /\/openai\/deployments\/gpt-4o-deploy\/chat\/completions\?api-version=2024-10-21$/);
  assert.equal(first.headers["api-key"], "azure-test-key"); // pragma: allowlist secret
});

test("azure: only `instanceof AzureOpenAI` changes on the wrapped instance, and the class keeps its prototype", () => {
  const raw = azureOver(azureWire());
  const azurePrototype = Object.getPrototypeOf(raw) as object;
  const wrapped = wrap(raw, { consentClient: cloud() });
  assert.ok(!(wrapped instanceof AzureOpenAI));
  assert.ok(wrapped instanceof OpenAI);
  assert.equal(wrapped.constructor, AzureOpenAI);
  assert.equal(AzureOpenAI.prototype, azurePrototype);
  assert.ok(azureOver(azureWire()) instanceof AzureOpenAI, "another client of the class is untouched");
  const detached = Object.getPrototypeOf(wrapped) as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(azurePrototype)) {
    // Read on the detached prototype: `withOptions` is also patched on the
    // instance itself, which is the derived-client rule, not this one.
    assert.equal(
      detached[name],
      (azurePrototype as Record<string, unknown>)[name],
      `${name} is not AzureOpenAI's own`,
    );
  }
});

test("azure: a failed wrap gives the client its prototype back", () => {
  const raw = azureOver(azureWire());
  const before = Object.getPrototypeOf(raw) as object;
  const routed = openai("http://127.0.0.1:9");
  Object.defineProperty(routed, "_buildWebSocketHeaders", { value: undefined, configurable: true, writable: true });
  assert.throws(() => wrap(raw, { consentClient: cloud(), credentials: { zero_retention: routed } }), UnsupportedProviderError);
  assert.equal(Object.getPrototypeOf(raw), before);
  assert.ok(raw instanceof AzureOpenAI);
});

test("azure: a subclass, a frozen client or a prototype that will not change is refused", () => {
  class HouseAzure extends AzureOpenAI {}
  const make = <T extends AzureOpenAI>(Klass: new (o: ConstructorParameters<typeof AzureOpenAI>[0]) => T): T =>
    new Klass({
      apiKey: "azure-test-key", // pragma: allowlist secret
      endpoint: "https://medhelp.openai.azure.com",
      apiVersion: "2024-10-21",
    });
  const refused = (client: object) =>
    assert.throws(
      () => wrap(client, { consentClient: cloud(), provider: "openai" }),
      (error: unknown) => error instanceof UnsupportedProviderError && error.message.includes("Azure OpenAI"),
    );
  refused(make(HouseAzure));
  const sealed = make(AzureOpenAI);
  Object.preventExtensions(sealed);
  refused(sealed);
  const stuck = new Proxy(make(AzureOpenAI), { setPrototypeOf: () => true });
  refused(stuck);
});

test("azure: wrapping twice detaches once", () => {
  const raw = azureOver(azureWire());
  wrap(raw, { consentClient: cloud() });
  const detached = Object.getPrototypeOf(raw) as object;
  const undo: Array<() => void> = [];
  assert.equal(closeSessions(raw, undo), undefined);
  assert.equal(Object.getPrototypeOf(raw), detached);
  assert.deepEqual(undo, []);
});

test("tripwire: openai tells Azure apart by `instanceof AzureOpenAI`, in its realtime modules only", () => {
  // The detached prototype works because nothing on the HTTP path asks whether
  // a client is Azure: only the realtime modules do, through `isAzure()`, an
  // `instanceof`. A file that starts naming AzureOpenAI or isAzure, or an
  // isAzure() that asks something else, may undo that: read it first.
  const root = packageRoot("openai");
  const naming = (pattern: RegExp) =>
    [...files(root)]
      .filter((path) => pattern.test(readFileSync(path, "utf8")))
      .map((path) => relative(root, path))
      .sort();
  const realtime = ["beta/realtime", "realtime"].flatMap((dir) =>
    ["internal-base", "websocket", "ws"].flatMap((name) => [`${dir}/${name}.js`, `${dir}/${name}.mjs`]),
  );
  assert.deepEqual(
    naming(/\bisAzure\b/),
    [...realtime, "realtime/translations/ws.js", "realtime/translations/ws.mjs"].sort(),
  );
  assert.deepEqual(
    naming(/\bAzureOpenAI\b/),
    ["azure.js", "azure.mjs", "beta/realtime/internal-base.js", "beta/realtime/internal-base.mjs", "index.js", "index.mjs", "realtime/internal-base.js", "realtime/internal-base.mjs"].sort(),
  );
  for (const path of ["realtime/internal-base", "beta/realtime/internal-base"]) {
    assert.match(readFileSync(join(root, `${path}.mjs`), "utf8"), /function isAzure\(client\) \{\s*return client instanceof AzureOpenAI;\s*\}/);
    assert.match(readFileSync(join(root, `${path}.js`), "utf8"), /function isAzure\(client\) \{\s*return client instanceof index_1\.AzureOpenAI;\s*\}/);
  }
});

// ── openai 7.46.0 or later: the release read off the client itself ───────────

/** An openai client that reports `version` as its release. */
function reporting(version: unknown, make: () => object = () => openai("http://127.0.0.1:9")): object {
  const client = make();
  Object.defineProperty(client, "getUserAgent", { value: () => version, configurable: true, writable: true });
  return client;
}

const tooOld = (error: unknown) =>
  error instanceof UnsupportedProviderError && error.message.includes("upgrade `openai` to 7.46.0 or later");

for (const [agent, accepted] of [
  ["OpenAI/JS 7.46.0", true],
  ["OpenAI/JS 7.100.0", true],
  ["OpenAI/JS 8.0.0", true],
  ["OpenAI/JS 7.47.0-beta.1", true],
  ["OpenAI/JS 7.46.0+build.5", true],
  ["OpenAI/JS 7.45.1", false],
  ["OpenAI/JS 7.18.0", false],
  ["OpenAI/JS 6.99.99", false],
  ["OpenAI/JS 7.46.0-beta.1", false],
  ["OpenAI/JS 7.46", false],
  ["OpenAI/JS banana", false],
  ["OpenAI/JS 07.46.0x", false],
  ["", false],
  [42, false],
  [undefined, false],
] as const) {
  test(`openai release ${JSON.stringify(agent)}: ${accepted ? "wrapped" : "refused"}`, () => {
    const client = reporting(agent);
    if (accepted) assert.doesNotThrow(() => wrap(client, { consentClient: cloud() }));
    else {
      assert.throws(() => wrap(client, { consentClient: cloud() }), tooOld);
      assert.ok(!Object.hasOwn(client, "_buildWebSocketHeaders"), "a refused wrap left its refusal behind");
    }
  });
}

test("openai release: a client without getUserAgent, or whose getUserAgent throws, is refused", () => {
  const missing = openai("http://127.0.0.1:9");
  Object.defineProperty(missing, "getUserAgent", { value: undefined, configurable: true, writable: true });
  assert.throws(() => wrap(missing, { consentClient: cloud() }), tooOld);
  const throwing = openai("http://127.0.0.1:9");
  Object.defineProperty(throwing, "getUserAgent", {
    value: () => {
      throw new Error("no version today");
    },
    configurable: true,
    writable: true,
  });
  assert.throws(() => wrap(throwing, { consentClient: cloud() }), tooOld);
});

test("openai release: an Azure client is held to the same floor", () => {
  assert.throws(() => wrap(reporting("AzureOpenAI/JS 7.45.1", () => azureOver(azureWire())), { consentClient: cloud() }), tooOld);
  assert.doesNotThrow(() => wrap(reporting("AzureOpenAI/JS 7.46.0", () => azureOver(azureWire())), { consentClient: cloud() }));
});

test("openai release: a client named in credentials is held to the same floor", () => {
  const raw = openai("http://127.0.0.1:9");
  assert.throws(
    () => wrap(raw, { consentClient: cloud(), credentials: { zero_retention: reporting("OpenAI/JS 7.45.1") } }),
    tooOld,
  );
  assert.ok(!Object.hasOwn(raw, "_buildWebSocketHeaders"));
});

test("openai release: a derived client is held to the same floor", () => {
  const raw = openai("http://127.0.0.1:9");
  const wrapped = wrap(raw, { consentClient: cloud() });
  // The library builds a derived client from `this.constructor`; one that
  // reports an older release must not come back wrapped.
  const prototype = OpenAI.prototype as unknown as { getUserAgent: () => string };
  const original = prototype.getUserAgent;
  try {
    prototype.getUserAgent = () => "OpenAI/JS 7.45.1";
    assert.throws(() => wrapped.withOptions({ timeout: 5_000 }), tooOld);
  } finally {
    prototype.getUserAgent = original;
  }
});

// ── class names a bundler minified: recognised by shape, never left open ─────

/**
 * Run `body` with these classes named as a minifier leaves them. A bundler that
 * minifies a provider library renames its classes and keeps every member, and
 * `wrap()` still recognises such a client by its call sites.
 */
function minified<T>(classes: ReadonlyArray<abstract new (...args: never[]) => unknown>, body: () => T): T {
  const names = classes.map((cls) => cls.name);
  for (const cls of classes) Object.defineProperty(cls, "name", { value: "a", configurable: true });
  try {
    return body();
  } finally {
    classes.forEach((cls, index) => Object.defineProperty(cls, "name", { value: names[index], configurable: true }));
  }
}

test("minified: an openai client whose class lost its name has its sessions refused", async () => {
  const wrapped = minified([OpenAI], () => wrap(openai("http://127.0.0.1:9"), { consentClient: cloud() }));
  assert.ok(Object.hasOwn(wrapped, "_buildWebSocketHeaders"), "the handshake hook was left open");
  await assert.rejects(
    OpenAIRealtimeWS.create(wrapped as unknown as OpenAI, { model: "gpt-realtime" }) as Promise<unknown>,
    UnenforcedCallError,
  );
  assert.throws(
    () => (wrapped as unknown as { _buildWebSocketHeaders: (headers: object) => object })._buildWebSocketHeaders({}),
    UnenforcedCallError,
  );
});

test("minified: an openai client below the floor is refused whatever its class is called", () => {
  minified([OpenAI], () => {
    const client = reporting("a/JS 7.45.1");
    assert.throws(() => wrap(client, { consentClient: cloud() }), tooOld);
    assert.ok(!Object.hasOwn(client, "_buildWebSocketHeaders"));
  });
});

test("minified: a subclass nobody can name, AzureOpenAI among them, is refused and nothing stays patched", () => {
  class House extends OpenAI {}
  for (const make of [
    () => azureOver(azureWire()),
    () => new House({ apiKey: "sk-test-default", baseURL: "http://127.0.0.1:9/v1" }), // pragma: allowlist secret
  ]) {
    minified([OpenAI, AzureOpenAI, House], () => {
      const raw = make();
      const prototype = Object.getPrototypeOf(raw) as object;
      const fetchBefore = (raw as unknown as Record<string, unknown>).fetch;
      assert.throws(
        () => wrap(raw, { consentClient: cloud() }),
        (error: unknown) =>
          error instanceof UnsupportedProviderError &&
          error.message.includes("class names") &&
          error.message.includes("AzureOpenAI"),
      );
      assert.equal(Object.getPrototypeOf(raw), prototype);
      assert.ok(!Object.hasOwn(raw, "_buildWebSocketHeaders"));
      assert.equal((raw as unknown as Record<string, unknown>).fetch, fetchBefore, "the transport guard was left installed");
    });
  }
});

test("closeSessions: the hook is read by shape for the openai library only, and from a prototype", () => {
  class Renamed {
    getUserAgent() {
      return "a/JS 7.55.0";
    }
    _buildWebSocketHeaders() {
      return {};
    }
  }
  const hooked = new Renamed();
  // Another library's client that happens to carry the name is not openai's.
  const untouched: Array<() => void> = [];
  assert.equal(closeSessions(hooked, untouched, "anthropic"), undefined);
  assert.equal(closeSessions(hooked, untouched), undefined);
  assert.deepEqual(untouched, []);
  const undo: Array<() => void> = [];
  assert.equal(closeSessions(hooked, undo, "openai"), undefined);
  assert.equal(undo.length, 1);
  assert.throws(() => hooked._buildWebSocketHeaders(), UnenforcedCallError);
  for (const step of undo) step();
  assert.deepEqual(hooked._buildWebSocketHeaders(), {});

  // No prototype to own the hook: nothing says which class this is.
  const bare = Object.assign(Object.create(null) as Record<string, unknown>, {
    getUserAgent: () => "a/JS 7.55.0",
    _buildWebSocketHeaders: () => ({}),
  });
  assert.match(closeSessions(bare, [], "openai") ?? "", /class names/);
});

test("closeSessions: a Gemini client whose class lost its name is closed by its address method", () => {
  class Renamed {
    readonly apiClient: unknown;
    constructor(apiClient: unknown) {
      this.apiClient = apiClient;
    }
  }
  const apiClient = { getWebsocketBaseUrl: () => "wss://127.0.0.1:9" };
  const undo: Array<() => void> = [];
  assert.equal(closeSessions(new Renamed(apiClient), undo, "google.genai"), undefined);
  assert.equal(undo.length, 1);
  assert.throws(() => apiClient.getWebsocketBaseUrl(), UnenforcedCallError);

  // Without the method, or for another library, there is nothing to tell it by.
  for (const other of [undefined, null, {}, "text"]) {
    assert.equal(closeSessions(new Renamed(other), [], "google.genai"), undefined);
  }
  const untouched = { getWebsocketBaseUrl: () => "wss://127.0.0.1:9" };
  assert.equal(closeSessions(new Renamed(untouched), [], "openai"), undefined);
  assert.doesNotThrow(() => untouched.getWebsocketBaseUrl());
});

// ── Gemini Live Interactions over WebRTC: no offer leaves on the raw fetch ────

/** A peer connection that produces an SDP offer and nothing else. */
function fakePeerConnectionFactory(): () => object {
  return () => ({
    connectionState: "new",
    iceConnectionState: "new",
    localDescription: { type: "offer", sdp: "v=0 fake-offer" },
    addEventListener() {},
    removeEventListener() {},
    createDataChannel: () => ({ readyState: "connecting", close() {}, addEventListener() {}, removeEventListener() {} }),
    createOffer: async () => ({ type: "offer", sdp: "v=0 fake-offer" }),
    setLocalDescription: async () => {},
    setRemoteDescription: async () => {},
    close() {},
  });
}

function signalingWire(): { fetch: typeof fetch; posts: string[] } {
  const posts: string[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if ((init?.method ?? "GET") !== "GET") posts.push(`${url} ${String(init?.body ?? "")}`);
    return new Response(JSON.stringify({ answer_sdp: "v=0 fake-answer" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: impl as typeof fetch, posts };
}

async function webrtcInteraction(client: GoogleGenAI): Promise<void> {
  const transport = new InteractionWebRTCTransport({ peerConnectionFactory: fakePeerConnectionFactory() } as never);
  await client.interactions.connect("int_1", { transport } as never, { timeoutMs: 300 } as never);
}

test("gemini interactions.connect over WebRTC: refused, and no SDP offer leaves on the raw fetch", async () => {
  const wrappedWire = signalingWire();
  const wrapped = wrap(new GoogleGenAI({ apiKey: "AIza-test-default", httpOptions: { baseUrl: "http://127.0.0.1:9", fetch: wrappedWire.fetch } }), { consentClient: cloud() }); // pragma: allowlist secret
  await assert.rejects(webrtcInteraction(wrapped as unknown as GoogleGenAI), UnenforcedCallError);
  assert.deepEqual(wrappedWire.posts, []);

  // The same call on a client nobody wrapped posts its offer outside any guard.
  const plainWire = signalingWire();
  const plain = new GoogleGenAI({ apiKey: "AIza-test-default", httpOptions: { baseUrl: "http://127.0.0.1:9", fetch: plainWire.fetch } }); // pragma: allowlist secret
  await webrtcInteraction(plain).catch(() => {});
  assert.equal(plainWire.posts.length, 1);
  assert.match(plainWire.posts[0] ?? "", /interactions\/int_1:webrtc .*offer_sdp/);
});

test("gemini interactions built before wrap() has its connect refused too", async () => {
  const raw = gemini("http://127.0.0.1:9");
  const surface = raw.interactions; // built and cached on the instance
  wrap(raw, { consentClient: cloud() });
  assert.throws(() => surface.connect("int_1", {}), UnenforcedCallError);
});

test("gemini: a surface whose connect will not take the refusal is reported, never handed out open", () => {
  const raw = gemini("http://127.0.0.1:9");
  const wrapped = wrap(raw, { consentClient: cloud() });
  const sealed = { connect() {} };
  Object.defineProperty(sealed, "connect", { value: sealed.connect, writable: false, configurable: false });
  Object.defineProperty(wrapped, "_interactions", { value: sealed, configurable: true, writable: true });
  assert.throws(() => (wrapped as unknown as { interactions: unknown }).interactions, UnenforcedCallError);

  const before = gemini("http://127.0.0.1:9");
  Object.defineProperty(before, "_interactions", { value: { connect: sealed.connect }, configurable: true, writable: true });
  Object.defineProperty((before as unknown as { _interactions: object })._interactions, "connect", {
    value: sealed.connect,
    writable: false,
    configurable: false,
  });
  assert.throws(() => wrap(before, { consentClient: cloud() }), UnsupportedProviderError);
});

// ── the closer, branch by branch ─────────────────────────────────────────────

test("closeSessions: shapes no library has are left alone", () => {
  const undo: Array<() => void> = [];
  assert.equal(closeSessions(Object.create(null) as object, undo), undefined);
  assert.equal(closeSessions(Object.create({ constructor: 5 }) as object, undo), undefined);
  assert.equal(closeSessions({}, undo), undefined);
  assert.deepEqual(undo, []);
});

test("closeSessions: a Gemini client without its API client, or without its address method, names the route", () => {
  class GoogleGenAI {
    constructor(apiClient?: object) {
      if (apiClient) Object.defineProperty(this, "apiClient", { value: apiClient });
    }
  }
  assert.match(closeSessions(new GoogleGenAI(), []) ?? "", /live\.connect/);
  assert.match(closeSessions(new GoogleGenAI({}), []) ?? "", /live\.connect/);
});

test("closeSessions: a route already refused is not refused twice", () => {
  const client = openai("http://127.0.0.1:9");
  const first: Array<() => void> = [];
  const second: Array<() => void> = [];
  assert.equal(closeSessions(client, first), undefined);
  assert.equal(closeSessions(client, second), undefined);
  assert.equal(first.length, 1);
  assert.deepEqual(second, []);
});

test("closeSessions: a write the client swallows is a route left open", () => {
  const swallowing = new Proxy(openai("http://127.0.0.1:9"), { defineProperty: () => true });
  const undo: Array<() => void> = [];
  // Named as wrap() writes it inside its own sentence: "…, and a Realtime, … could not be refused on it."
  assert.equal(closeSessions(swallowing, undo), "a Realtime, Responses or Live WebSocket class");
  assert.deepEqual(undo, []);
});

test("a refusal opens its sentence with the route, capital first", () => {
  const wrapped = wrap(openai("http://127.0.0.1:9"), { consentClient: cloud() }) as unknown as {
    _buildWebSocketHeaders: (headers: object) => object;
  };
  assert.throws(
    () => wrapped._buildWebSocketHeaders({}),
    (error: unknown) =>
      error instanceof UnenforcedCallError &&
      error.message.startsWith("A Realtime, Responses or Live WebSocket class opens a WebSocket session"),
  );
});

// ── the HTTP net is unchanged ────────────────────────────────────────────────

test("the HTTP net and the declared call sites are unchanged", async () => {
  const sent: Array<{ url: string; headers: Headers }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sent.push({ url, headers: new Headers(init?.headers) });
    return new Response(
      JSON.stringify({
        id: "c",
        object: "chat.completion",
        created: 0,
        model: "gpt-4o",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const cc = cloud();
  const client = wrap(new OpenAI({ apiKey: "sk-test", fetch: fetchImpl, maxRetries: 0 }), { consentClient: cc }); // pragma: allowlist secret
  await client.chat.completions.create({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
  assert.equal(cc.calls.length, 1);
  assert.equal(sent[0]?.headers.get("X-AI-Consent-Token"), "act.test.1");
  await assert.rejects(client.embeddings.create({ model: "text-embedding-3-small", input: MARKER }), (error: unknown) =>
    error instanceof Error && (error instanceof UnenforcedCallError || error.cause instanceof UnenforcedCallError),
  );
  assert.equal(sent.length, 1);
});

// ── tripwires: a route a library adds cannot arrive quietly ──────────────────

/** Where a library is installed: next to this package, as `npm ci` puts it. */
function packageRoot(name: string): string {
  return fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url));
}

function* files(root: string): Generator<string> {
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) {
      if (entry !== "node_modules" && entry !== "src") yield* files(path);
    } else if (/\.(m?js)$/.test(entry)) yield path;
  }
}

const OPENS_A_SOCKET = /new WebSocket\(|new WS\.WebSocket\(|new NodeWs\.WebSocket\(|from ['"]ws['"]|require\(['"]ws['"]\)|RTCPeerConnection/;

/**
 * Every file of a supported library that opens a socket, as the installed
 * versions ship them. A new one is a new way out until somebody has read it and
 * either closed it in `src/sockets.ts` (with a route in ROUTES above) or shown
 * that it opens nothing a wrapped client can reach.
 */
const SOCKET_FILES: Record<string, readonly string[]> = {
  openai: [
    "beta/realtime/websocket", // ROUTES: beta OpenAIRealtimeWebSocket
    "beta/realtime/ws", // ROUTES: beta OpenAIRealtimeWS
    "lib/webrtc/connection", // browser RTCPeerConnection: not a call this client makes (docs)
    "realtime/translations/ws", // ROUTES: OpenAIRealtimeTranslationWS
    "realtime/websocket", // ROUTES: OpenAIRealtimeWebSocket
    "realtime/ws", // ROUTES: OpenAIRealtimeWS
    "resources/beta/responses/ws", // ROUTES: beta ResponsesWS
    "resources/live/forks/ws", // ROUTES: ForksWS
    "resources/live/sideband/ws", // ROUTES: SidebandWS
    "resources/live/ws", // ROUTES: LiveWS
    "resources/responses/ws", // ROUTES: ResponsesWS
  ],
  "@google/genai": ["dist/index", "dist/node/index", "dist/web/index"], // live, live.music, interactions
  "@mistralai/mistralai": ["esm/extra/realtime/speech", "esm/extra/realtime/transcription"], // built from options, no client
  "@anthropic-ai/sdk": [],
};

for (const [library, expected] of Object.entries(SOCKET_FILES)) {
  test(`tripwire: every ${library} file that opens a socket is classified`, () => {
    const root = packageRoot(library);
    const found = new Set<string>();
    for (const path of files(root)) {
      if (OPENS_A_SOCKET.test(readFileSync(path, "utf8"))) found.add(relative(root, path).replace(/\.(m?js)$/, ""));
    }
    assert.deepEqual(
      [...found].sort(),
      [...expected].sort(),
      `${library} changed which of its files open a socket: read the new one, close it in src/sockets.ts ` +
        "with a route in ROUTES above, then update this list.",
    );
  });
}

test("tripwire: @google/genai opens its sessions from the places src/sockets.ts closes", () => {
  // The library ships as one bundle per platform, so a file-level tripwire would
  // not see a new session route added inside it. Each socket it opens goes
  // through `webSocketFactory.create(`: live, live.music, and since 3.6 Live
  // Interactions, each after an address read from `getWebsocketBaseUrl()` (one
  // definition, two reads; interactions reads it through `?.call`). The raw
  // `getFetch()` serves the NextGen SDK builder, which the net guards, and the
  // WebRTC offer of interactions, which `interactions.connect()` refuses.
  for (const bundle of ["dist/index.mjs", "dist/node/index.mjs", "dist/web/index.mjs"]) {
    const source = readFileSync(join(packageRoot("@google/genai"), bundle), "utf8");
    assert.equal(source.split("webSocketFactory.create(").length - 1, 3, `${bundle}: a session route was added or removed`);
    assert.equal(source.split("getWebsocketBaseUrl()").length - 1, 3, `${bundle}: the address is read elsewhere now`);
    assert.equal(source.split("getFetch").length - 1, 3, `${bundle}: the raw fetch is used elsewhere now`);
  }
});

/** Every `connect` method reachable through a client's own data properties. */
function connectPaths(root: object, prefix = "", depth = 0, seen = new Set<object>()): string[] {
  if (depth > 3 || seen.has(root)) return [];
  seen.add(root);
  const found: string[] = [];
  for (const key of Object.keys(root)) {
    const descriptor = Object.getOwnPropertyDescriptor(root, key);
    const value = descriptor && "value" in descriptor ? (descriptor.value as unknown) : undefined;
    if (value === null || typeof value !== "object") continue;
    if (typeof (value as { connect?: unknown }).connect === "function") found.push(`${prefix}${key}.connect`);
    found.push(...connectPaths(value, `${prefix}${key}.`, depth + 1, seen));
  }
  return found;
}

test("tripwire: the only connect() on a supported client is Gemini's live and live.music", () => {
  const clients: Record<string, object> = {
    openai: openai("http://127.0.0.1:9"),
    gemini: gemini("http://127.0.0.1:9"),
    anthropic: new Anthropic({ apiKey: "sk-ant-test", baseURL: "http://127.0.0.1:9" }), // pragma: allowlist secret
    mistral: new Mistral({ apiKey: "mk-test", serverURL: "http://127.0.0.1:9" }), // pragma: allowlist secret
  };
  const found = Object.fromEntries(Object.entries(clients).map(([name, c]) => [name, connectPaths(c).sort()]));
  assert.deepEqual(found, {
    openai: [],
    gemini: ["live.connect", "live.music.connect"], // interactions sits behind an accessor
    anthropic: [],
    mistral: [],
  });
});
