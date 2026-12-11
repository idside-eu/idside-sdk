/**
 * A parameter forced only on a client that declared it can carry it.
 *
 * Some parameters reach only some clients: `store` in Gemini's generation
 * config leaves `@google/genai` from 2.31.0 — an older release drops it from
 * the request without an error — and Vertex AI mode refuses it. The
 * descriptor marks such a parameter `requires: "declared"`. The SDK reads off
 * the wrapped client whether it can carry it and says so in the authorize
 * request (`declared_params`); the cloud forces it on that client only.
 *
 * Held here against the installed `@google/genai`, and — when a directory of
 * older releases is named by `IDSIDE_GENAI_RELEASES` — against each of them:
 *
 * - the reading is a fact about the client, never an option, and anything
 *   unreadable declares nothing;
 * - the authorize body gains `declared_params` only when there is something to
 *   declare: every other call sends exactly the body it sent before;
 * - a forced `store: false` leaves on the wire, over the caller's own
 *   `store: true`, which is hashed as written;
 * - a forced parameter the call did not declare stops the call before anything
 *   is sent to the provider, where it used to vanish without a word.
 *
 * Mirrors packages/python/tests/test_declared_params.py.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { GoogleGenAI } from "@google/genai";
import { wrap } from "../src/consent.ts";
import { GeminiAdapter, GenericAdapter } from "../src/adapters/index.ts";
import type { ProviderAdapter } from "../src/adapters/index.ts";
import { declarableOn, loadDescriptors, rawDescriptors } from "../src/descriptors.ts";
import type { RawDescriptor } from "../src/descriptors.ts";
import { ConsentTokenError } from "../src/exceptions.ts";
import { HttpConsentClient } from "../src/transport.ts";
import type { AuthorizeRequest, ConsentDecision } from "../src/transport.ts";

const GEMINI = loadDescriptors().get("gemini")!;
const OK = { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP", index: 0 }] };
const ALLOW = {
  decision: "allow",
  consent_state: { "retention.conversation": false },
  params_forced: {},
  mode: "test",
  act_token: "act.jwt.token",
  token_id: "act_01k4f9h2m3",
  expires_at: "2026-09-12T12:00:00Z",
  source: "default_policy",
  legal_basis: "legitimate_interest",
  binding: "user_id",
};

interface Wire {
  readonly bodies: Array<Record<string, unknown>>;
  readonly fetch: (input: unknown, init?: RequestInit) => Promise<Response>;
}

/** Google's side: every body that would have left, answered with one candidate. */
function googleWire(): Wire {
  const bodies: Array<Record<string, unknown>> = [];
  return {
    bodies,
    async fetch(input: unknown, init?: RequestInit): Promise<Response> {
      const url = input instanceof Request ? input.url : String(input);
      const text = input instanceof Request ? await input.clone().text() : String(init?.body ?? "");
      bodies.push(JSON.parse(text) as Record<string, unknown>);
      if (url.includes(":streamGenerateContent")) {
        return new Response(`data: ${JSON.stringify(OK)}\r\n\r\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(JSON.stringify(OK), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
}

/** The real HTTP consent client, on a stubbed cloud recording each authorize body. */
function cloud(forced: Record<string, unknown> = {}): { client: HttpConsentClient; bodies: Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = [];
  const client = new HttpConsentClient("https://cloud.declared.test", {
    fetch: (async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/content-policy") {
        return new Response(JSON.stringify({ enabled: false }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const binding = "user_id" in body ? "user_id" : "api_key";
      return new Response(JSON.stringify({ ...ALLOW, params_forced: forced, binding }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  return { client, bodies };
}

async function withGlobalFetch<T>(w: Wire, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = w.fetch as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

const GEMINI_KEY = "gemini-test-key"; // pragma: allowlist secret

function developer(): GoogleGenAI {
  return new GoogleGenAI({ apiKey: GEMINI_KEY });
}

function vertex(): GoogleGenAI {
  // pragma: allowlist secret
  return new GoogleGenAI({ vertexai: true, apiKey: GEMINI_KEY });
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) void _chunk;
}

function hashOf(params: Record<string, unknown>): string {
  return new GeminiAdapter(GEMINI).extractRequestMetadata(params).requestHash;
}

// ── The descriptor ──────────────────────────────────────────────────────────

test("the descriptor names what a Gemini call site must declare, and nothing elsewhere", () => {
  for (const site of GEMINI.callSites) assert.deepEqual([...site.declarableParams], ["store"], site.id);
  for (const [name, descriptor] of loadDescriptors()) {
    if (name === "gemini") continue;
    for (const site of descriptor.callSites) assert.deepEqual([...site.declarableParams], [], `${name}:${site.id}`);
  }
});

test("a declared parameter without call sites applies to every site; one without requires to none", () => {
  const raw = structuredClone(rawDescriptors().get("gemini")) as unknown as RawDescriptor & {
    enforcement: Record<string, { params?: Array<Record<string, unknown>> }>;
  };
  const store = raw.enforcement["retention.conversation"]!.params![0]!;
  store.call_sites = ["models.generate_content"];
  assert.deepEqual(declarableOn(raw, "models.generate_content"), ["store"]);
  assert.deepEqual(declarableOn(raw, "models.generate_content_stream"), []);
  delete store.call_sites;
  assert.deepEqual(declarableOn(raw, "models.generate_content"), ["store"]);
  assert.deepEqual(declarableOn(raw, "a.site.nobody.lists"), ["store"]);
  delete store.requires;
  assert.deepEqual(declarableOn(raw, "models.generate_content"), []);
  delete (raw as { enforcement?: unknown }).enforcement;
  assert.deepEqual(declarableOn(raw, "models.generate_content"), []);
});

test("a declarable parameter with no known floor is not carried", () => {
  const sites = GEMINI.callSites.map((site) => ({ ...site, declarableParams: ["store", "newer_lever"] }));
  const adapter = new GeminiAdapter({ ...GEMINI, callSites: sites });
  assert.deepEqual([...adapter.carriableParams(developer())], ["store"]);
});

// ── The reading: a fact about the client ────────────────────────────────────

test("a Developer API client on a library that carries store declares it", () => {
  assert.deepEqual([...new GeminiAdapter(GEMINI).carriableParams!(developer())], ["store"]);
});

test("a Vertex AI client declares nothing", () => {
  const client = vertex();
  assert.equal(client.vertexai, true);
  assert.deepEqual([...new GeminiAdapter(GEMINI).carriableParams!(client)], []);
});

test("the generic engine declares nothing", () => {
  const adapter: ProviderAdapter = new GenericAdapter(loadDescriptors().get("openai")!);
  assert.equal(adapter.carriableParams, undefined);
});

/** A client whose `apiClient` answers as told. */
function shaped(apiClient: unknown): object {
  return { apiClient };
}

const DEV = () => false;
const ua = (agent: unknown) => () => ({ "User-Agent": agent });

test("a release that is unreadable, older or of another shape declares nothing", () => {
  const adapter = new GeminiAdapter(GEMINI);
  const cases: Array<[string, object, string[]]> = [
    ["the floor itself", shaped({ isVertexAI: DEV, getDefaultHeaders: ua("google-genai-sdk/2.31.0 gl-node/v24.15.0") }), ["store"]],
    ["above, alone", shaped({ isVertexAI: DEV, getDefaultHeaders: ua("google-genai-sdk/10.0.0") }), ["store"]],
    ["a build suffix", shaped({ isVertexAI: DEV, getDefaultHeaders: ua("google-genai-sdk/2.31.0+build.1 gl-node/v24") }), ["store"]],
    ["just below", shaped({ isVertexAI: DEV, getDefaultHeaders: ua("google-genai-sdk/2.30.0 gl-node/v24.15.0") }), []],
    ["an older major", shaped({ isVertexAI: DEV, getDefaultHeaders: ua("google-genai-sdk/1.99.99") }), []],
    ["a pre-release of the floor", shaped({ isVertexAI: DEV, getDefaultHeaders: ua("google-genai-sdk/2.31.0-rc.1 gl-node/v24") }), []],
    ["another library", shaped({ isVertexAI: DEV, getDefaultHeaders: ua("other-sdk/9.9.9 google-genai-sdk/3.0.0") }), []],
    ["a leading zero", shaped({ isVertexAI: DEV, getDefaultHeaders: ua("google-genai-sdk/02.31.0") }), []],
    ["no space after", shaped({ isVertexAI: DEV, getDefaultHeaders: ua("google-genai-sdk/2.31.0x") }), []],
    ["not a string", shaped({ isVertexAI: DEV, getDefaultHeaders: ua(231) }), []],
    ["no agent", shaped({ isVertexAI: DEV, getDefaultHeaders: () => ({}) }), []],
    ["headers that are not an object", shaped({ isVertexAI: DEV, getDefaultHeaders: () => null }), []],
    ["headers that throw", shaped({ isVertexAI: DEV, getDefaultHeaders: () => { throw new Error("no"); } }), []],
    ["no headers method", shaped({ isVertexAI: DEV }), []],
    ["Vertex AI", shaped({ isVertexAI: () => true, getDefaultHeaders: ua("google-genai-sdk/3.6.1") }), []],
    ["a mode that is not false", shaped({ isVertexAI: () => undefined, getDefaultHeaders: ua("google-genai-sdk/3.6.1") }), []],
    ["a mode that throws", shaped({ isVertexAI: () => { throw new Error("no"); }, getDefaultHeaders: ua("google-genai-sdk/3.6.1") }), []],
    ["no mode method", shaped({ getDefaultHeaders: ua("google-genai-sdk/3.6.1") }), []],
    ["no apiClient", {}, []],
    ["an apiClient that is not an object", shaped("apiClient"), []],
  ];
  for (const [label, client, expected] of cases) {
    assert.deepEqual([...adapter.carriableParams!(client)], expected, label);
  }
});

test("an apiClient behind an accessor is not read: no getter runs", () => {
  let ran = false;
  const client = {
    get apiClient() {
      ran = true;
      return { isVertexAI: DEV, getDefaultHeaders: ua("google-genai-sdk/3.6.1") };
    },
  };
  assert.deepEqual([...new GeminiAdapter(GEMINI).carriableParams!(client)], []);
  assert.equal(ran, false);
});

test("a client that throws when its properties are listed declares nothing", () => {
  const client = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw new Error("no");
      },
    },
  );
  assert.deepEqual([...new GeminiAdapter(GEMINI).carriableParams!(client)], []);
});

test("tripwire: what is declared is what the installed library sends", async () => {
  const w = googleWire();
  const client = developer();
  const carried = [...new GeminiAdapter(GEMINI).carriableParams!(client)];
  assert.deepEqual(carried, ["store"]);
  await withGlobalFetch(w, async () => {
    for (const name of carried) {
      await client.models.generateContent({ model: "gemini-2.5-flash", contents: "hi", config: { [name]: false } });
      assert.equal(w.bodies.at(-1)![name], false, name);
    }
  });
});

// ── The authorize request ───────────────────────────────────────────────────

for (const [method, callSite] of [
  ["generateContent", "models.generate_content"],
  ["generateContentStream", "models.generate_content_stream"],
] as const) {
  test(`a client that can carry store declares it (${method})`, async () => {
    const c = cloud();
    const w = googleWire();
    await withGlobalFetch(w, async () => {
      const client = wrap(developer(), { consentClient: c.client });
      const result = await client.models[method]({ model: "gemini-2.5-flash", contents: "hi", user_id: "usr_marie_456" });
      if (method === "generateContentStream") await drain(result as AsyncIterable<unknown>);
    });
    assert.deepEqual(c.bodies, [
      {
        provider: "gemini",
        model: "gemini-2.5-flash",
        request_hash: hashOf({ model: "gemini-2.5-flash", contents: "hi" }),
        call_site: callSite,
        credential_postures: [],
        user_id: "usr_marie_456",
        declared_params: ["store"],
      },
    ]);
    assert.equal("store" in w.bodies[0]!, false); // nothing forced, nothing added
  });
}

test("a Vertex AI client sends the body it always sent", async () => {
  const c = cloud();
  const w = googleWire();
  await withGlobalFetch(w, async () => {
    const client = wrap(vertex(), { consentClient: c.client });
    await client.models.generateContent({ model: "gemini-2.5-flash", contents: "hi", user_id: "usr_marie_456" });
  });
  assert.deepEqual(c.bodies, [
    {
      provider: "gemini",
      model: "gemini-2.5-flash",
      request_hash: hashOf({ model: "gemini-2.5-flash", contents: "hi" }),
      call_site: "models.generate_content",
      credential_postures: [],
      user_id: "usr_marie_456",
    },
  ]);
});

test("an OpenAI call sends the body it always sent, and a store with no requires still lands", async () => {
  const c = cloud({ store: false });
  const sent: Array<Record<string, unknown>> = [];
  const client = wrap(
    { chat: { completions: { create: async (body: Record<string, unknown>) => (sent.push(body), { id: "chatcmpl_1" }) } } },
    { adapter: new GenericAdapter(loadDescriptors().get("openai")!), consentClient: c.client },
  );
  await client.chat.completions.create({ model: "gpt-4o-mini", messages: [], user_id: "usr_marie_456" });
  assert.deepEqual(c.bodies, [
    {
      provider: "openai",
      model: "gpt-4o-mini",
      request_hash: c.bodies[0]!.request_hash,
      call_site: "chat.completions.create",
      credential_postures: [],
      user_id: "usr_marie_456",
    },
  ]);
  assert.equal(sent[0]!.store, false);
});

for (const provider of ["openai", "anthropic", "mistral", "deepseek"]) {
  test(`every other provider sends the body it always sent (${provider})`, async () => {
    const descriptor = loadDescriptors().get(provider)!;
    const site = descriptor.callSites[0]!;
    const sent: unknown[] = [];
    let client: Record<string, unknown> = {
      [site.path.at(-1)!]: async (body: unknown) => (sent.push(body), { id: "resp_1" }),
    };
    for (const part of [...site.path.slice(0, -1)].reverse()) client = { [part]: client };
    const c = cloud();
    const wrapped = wrap(client, { adapter: new GenericAdapter(descriptor), consentClient: c.client }) as unknown as Record<
      string,
      unknown
    >;
    let target: unknown = wrapped;
    for (const part of site.path) target = (target as Record<string, unknown>)[part];
    await (target as (body: unknown) => Promise<unknown>)({ model: "model-x", messages: [], user_id: "usr_marie_456" });
    assert.deepEqual(c.bodies, [
      {
        provider,
        model: "model-x",
        request_hash: c.bodies[0]!.request_hash,
        call_site: site.id,
        credential_postures: [],
        user_id: "usr_marie_456",
      },
    ]);
    assert.equal(sent.length, 1);
  });
}

test("a routed Vertex AI client withdraws the declaration; Developer API ones keep it", async () => {
  for (const [alternative, expected] of [
    [vertex(), undefined],
    [developer(), ["store"]],
  ] as const) {
    const c = cloud();
    await withGlobalFetch(googleWire(), async () => {
      const client = wrap(developer(), { consentClient: c.client, credentials: { billed: alternative } });
      await client.models.generateContent({ model: "gemini-2.5-flash", contents: "hi" });
    });
    assert.deepEqual(c.bodies[0]!.declared_params, expected);
  }
});

test("a consent client of its own hears the declaration as a sorted list", async () => {
  const asked: AuthorizeRequest[] = [];
  const own = {
    async authorize(request: AuthorizeRequest): Promise<ConsentDecision> {
      asked.push(request);
      return { consentState: {}, paramsForced: {}, actToken: "act.jwt.token", source: "default_policy", legalBasis: "legitimate_interest", binding: "api_key", constraints: {} };
    },
  };
  await withGlobalFetch(googleWire(), async () => {
    await wrap(developer(), { consentClient: own }).models.generateContent({ model: "gemini-2.5-flash", contents: "hi" });
  });
  assert.deepEqual(asked[0]!.declaredParams, ["store"]);
});

test("the transport sends a declaration sorted, and an empty one not at all", async () => {
  for (const [declared, expected] of [
    [[], undefined],
    [["zeta", "alpha"], ["alpha", "zeta"]],
  ] as const) {
    const c = cloud();
    await c.client.authorize({ provider: "gemini", model: "gemini-2.5-flash", requestHash: "sha256:00", declaredParams: declared });
    assert.deepEqual(c.bodies[0]!.declared_params, expected);
    assert.equal("declared_params" in c.bodies[0]!, expected !== undefined);
  }
});

// ── Applying a forced `store: false` ────────────────────────────────────────

class TypedConfig {
  store = true;
  toJSON(): Record<string, unknown> {
    return { store: this.store };
  }
}

for (const method of ["generateContent", "generateContentStream"] as const) {
  for (const shape of ["absent", "object", "typed"] as const) {
    test(`a forced store: false leaves on the wire (${method}, config ${shape})`, async () => {
      const c = cloud({ store: false });
      const w = googleWire();
      const config = shape === "absent" ? undefined : shape === "object" ? { store: true } : new TypedConfig();
      const params: Record<string, unknown> = { model: "gemini-2.5-flash", contents: "hi" };
      if (config !== undefined) params.config = config;
      await withGlobalFetch(w, async () => {
        const client = wrap(developer(), { consentClient: c.client });
        const result = await client.models[method]({ ...params } as never);
        if (method === "generateContentStream") await drain(result as AsyncIterable<unknown>);
      });
      assert.equal(w.bodies[0]!.store, false);
      assert.equal(c.bodies[0]!.request_hash, hashOf(params));
      if (config !== undefined) assert.equal((config as { store: boolean }).store, true); // untouched
    });
  }
}

// ── Refusing a forced parameter the call did not declare ────────────────────

test("a forced store on a client that did not declare it stops the call before Google", async () => {
  const c = cloud({ store: false });
  const w = googleWire();
  const error = await withGlobalFetch(w, async () => {
    const client = wrap(vertex(), { consentClient: c.client });
    return client.models
      .generateContent({ model: "gemini-2.5-flash", contents: "hi", user_id: "usr_marie_456" })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
  });
  assert.ok(error instanceof ConsentTokenError, String(error));
  assert.equal(w.bodies.length, 0, "the provider was called");
  assert.equal(c.bodies.length, 1);
  assert.match(error.message, /'store'/);
  assert.match(error.message, /did not declare/);
  assert.match(error.message, /The AI call was not made/);
  assert.ok(!error.message.includes("usr_marie_456"));
  assert.ok(!error.message.includes("act.jwt.token"));
});

test("a forced name the descriptor does not mark still lands", async () => {
  const c = cloud({ seed: 7 });
  const w = googleWire();
  await withGlobalFetch(w, async () => {
    await wrap(vertex(), { consentClient: c.client }).models.generateContent({ model: "gemini-2.5-flash", contents: "hi" });
  });
  assert.equal((w.bodies[0]!.generationConfig as Record<string, unknown>).seed, 7);
});

// ── The floor, on every release a directory holds ───────────────────────────

/**
 * Releases of `@google/genai` side by side, each installed as
 * `<dir>/v<version>/node_modules/@google/genai`. Named by
 * `IDSIDE_GENAI_RELEASES`; skipped when it is not set or a release is missing,
 * because CI installs one release only. The installed one is held above.
 */
const RELEASES = process.env.IDSIDE_GENAI_RELEASES;
const FLOOR_CASES: Array<[string, boolean]> = [
  ["2.22.0", false],
  ["2.30.0", false],
  ["2.31.0", true],
  ["3.1.0", true],
  ["3.6.1", true],
];
const present =
  RELEASES !== undefined &&
  FLOOR_CASES.every(([version]) => existsSync(join(RELEASES, `v${version}`, "node_modules", "@google", "genai")));

test("the floor holds on every release of @google/genai at hand", { skip: present ? false : "IDSIDE_GENAI_RELEASES names no complete set of releases" }, async () => {
  for (const [version, declares] of FLOOR_CASES) {
    const root = join(RELEASES!, `v${version}`, "node_modules", "@google", "genai");
    const required = createRequire(join(root, "package.json"));
    const mod = required(root) as { GoogleGenAI: new (options: Record<string, unknown>) => GoogleGenAI };
    assert.equal((required(join(root, "package.json")) as { version: string }).version, version);
    // pragma: allowlist secret
    const client = new mod.GoogleGenAI({ apiKey: GEMINI_KEY });
    const carried = [...new GeminiAdapter(GEMINI).carriableParams!(client)];
    assert.deepEqual(carried, declares ? ["store"] : [], version);
    // pragma: allowlist secret
    assert.deepEqual([...new GeminiAdapter(GEMINI).carriableParams!(new mod.GoogleGenAI({ vertexai: true, apiKey: GEMINI_KEY }))], [], `${version} Vertex`);
    // What the library does with the field, the SDK out of the way: carried
    // from the floor, dropped without a word below it.
    const w = googleWire();
    await withGlobalFetch(w, () =>
      client.models.generateContent({ model: "gemini-2.5-flash", contents: "hi", config: { store: false } }),
    );
    assert.equal("store" in w.bodies[0]!, declares, `${version}: store on the wire`);

    // And through the SDK, under a cloud that forces `store: false` whatever
    // was declared: from the floor it leaves on the wire; below it the call
    // stops before Google, where it used to leave without the field.
    // pragma: allowlist secret
    const raw = new mod.GoogleGenAI({ apiKey: GEMINI_KEY });
    const asked: AuthorizeRequest[] = [];
    const forcing = {
      async authorize(request: AuthorizeRequest): Promise<ConsentDecision> {
        asked.push(request);
        return { consentState: {}, paramsForced: { store: false }, actToken: "act.jwt.token", source: "default_policy", legalBasis: "legitimate_interest", binding: "api_key", constraints: {} };
      },
    };
    const sdkWire = googleWire();
    const failure = await withGlobalFetch(sdkWire, () =>
      wrap(raw, { consentClient: forcing })
        .models.generateContent({ model: "gemini-2.5-flash", contents: "hi" })
        .then(
          () => undefined,
          (error: unknown) => error,
        ),
    );
    assert.deepEqual(asked[0]!.declaredParams, declares ? ["store"] : undefined, `${version}: declared`);
    if (declares) {
      assert.equal(failure, undefined, `${version}: ${String(failure)}`);
      assert.equal(sdkWire.bodies[0]!.store, false, `${version}: forced store on the wire`);
    } else {
      assert.ok(failure instanceof ConsentTokenError, `${version}: ${String(failure)}`);
      assert.equal(sdkWire.bodies.length, 0, `${version}: Google was called`);
    }
  }
});
