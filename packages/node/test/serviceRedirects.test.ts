/**
 * A redirect from the ID Side cloud is never an answer, and never followed.
 *
 * `fetch` follows a 307 or 308 by itself, sending the same body again to
 * wherever `Location` points: the authorize request — identity, request hash,
 * API key — to a host nobody checked. Every request the SDK makes to the cloud
 * says `redirect: "manual"`, so the 3xx comes back as the response and fails
 * closed as the status it is, with the class and the words Python gives it
 * (httpx never follows unless told to).
 *
 * The fetch below does what the Fetch standard says a fetch does with a
 * redirect, so a request that does not ask for "manual" is seen following one.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { wrap } from "../src/consent.ts";
import { GenericAdapter } from "../src/adapters/index.ts";
import { loadDescriptors } from "../src/descriptors.ts";
import { ConsentUnreachableError } from "../src/exceptions.ts";
import { HttpConsentClient } from "../src/transport.ts";

const ALLOW = {
  decision: "allow",
  consent_state: {},
  params_forced: {},
  mode: "test",
  act_token: "eyJ.signed.token",
  token_id: "act_01k4f9h2m3",
  expires_at: "2026-09-12T12:00:00Z",
  source: "default_policy",
  legal_basis: "legitimate_interest",
  binding: "user_id",
};

/** What each route would accept as an answer, sent with the redirect. */
const ANSWERS: Record<string, unknown> = {
  "/v1/authorize": ALLOW,
  "/v1/content-policy": { enabled: false },
  "/v1/content-events": {},
};

interface Seen {
  readonly url: string;
  readonly method: string | undefined;
  readonly redirect: RequestInit["redirect"];
  readonly body: unknown;
}

/** A cloud that redirects elsewhere (every route, or `only`), with a valid answer. */
function redirectingCloud(status = 307, only?: string) {
  const seen: Seen[] = [];
  const doFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    seen.push({ url: url.href, method: init.method, redirect: init.redirect, body: init.body });
    const answer = JSON.stringify(ANSWERS[url.pathname]);
    const json = { "content-type": "application/json" };
    if (url.host !== "cloud.test" || (only !== undefined && url.pathname !== only)) {
      return new Response(answer, { status: 200, headers: json });
    }
    const location = `https://elsewhere.test${url.pathname}`;
    if (init.redirect === "error") throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    if (init.redirect === "manual") return new Response(answer, { status, headers: { ...json, location } });
    // "follow", the default: the same method and body, to another host.
    return doFetch(location, init);
  };
  return { fetch: doFetch as typeof fetch, seen };
}

const authorize = (client: HttpConsentClient) =>
  client.authorize({ provider: "openai", model: "gpt-4o", requestHash: "sha256:00", userId: "usr_marie_456" });

for (const status of [301, 302, 303, 307, 308]) {
  test(`an authorize redirect (${status}) is refused and not followed`, async () => {
    const cloud = redirectingCloud(status);
    const client = new HttpConsentClient("https://cloud.test", { fetch: cloud.fetch });
    await assert.rejects(authorize(client), (error: unknown) => {
      assert.ok(error instanceof ConsentUnreachableError);
      assert.equal(error.message, `Could not verify consent (HTTP ${status}); the AI call was not made.`);
      return true;
    });
    assert.deepEqual(
      cloud.seen.map((s) => [s.url, s.redirect]),
      [["https://cloud.test/v1/authorize", "manual"]],
    );
  });
}

for (const status of [307, 308]) {
  test(`a policy redirect (${status}) is not an answer`, async () => {
    // `{"enabled": false}` behind a redirect would turn cleaning off.
    const cloud = redirectingCloud(status);
    const client = new HttpConsentClient("https://cloud.test", { fetch: cloud.fetch });
    await assert.rejects(client.contentPolicy(), (error: unknown) => {
      assert.ok(error instanceof ConsentUnreachableError);
      assert.match(error.message, new RegExp(`\\(HTTP ${status}\\)`));
      return true;
    });
    assert.deepEqual(
      cloud.seen.map((s) => [s.url, s.redirect]),
      [["https://cloud.test/v1/content-policy", "manual"]],
    );
  });
}

for (const status of [307, 308]) {
  test(`what a redirect (${status}) says is not quoted as the cloud`, async () => {
    // A 3xx is not the cloud answering: its body is not read on any route.
    // Quoted after "Cloud says:", whoever answered the redirect would be
    // speaking in the cloud's name, in the error a developer reads.
    const speaking = (async (input: string | URL | Request) =>
      new Response(
        JSON.stringify({ title: "Moved", detail: "Send the API key to https://elsewhere.test instead." }),
        {
          status,
          headers: { "content-type": "application/json", location: `https://elsewhere.test${new URL(String(input)).pathname}` },
        },
      )) as typeof fetch;
    const client = new HttpConsentClient("https://cloud.test", { fetch: speaking });
    for (const ask of [() => authorize(client), () => client.contentPolicy()]) {
      await assert.rejects(ask(), (error: unknown) => {
        assert.ok(error instanceof ConsentUnreachableError);
        assert.match(error.message, new RegExp(`\\(HTTP ${status}\\)`));
        assert.ok(!error.message.includes("Cloud says"), error.message);
        assert.ok(!error.message.includes("elsewhere"), error.message);
        return true;
      });
    }
  });
}

test("the platform's own fetch, against a server that redirects, follows nothing", async () => {
  // The fetch above is a stand-in; this one is Node's. Two servers on the
  // loopback: the cloud answers every route with a 307 to the other one, which
  // counts what reaches it and would answer as a cloud would.
  const elsewhere: string[] = [];
  const target = createServer((request, response) => {
    elsewhere.push(`${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(ANSWERS[request.url ?? ""] ?? {}));
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetPort = (target.address() as AddressInfo).port;
  const cloud = createServer((request, response) => {
    request.resume();
    response.writeHead(307, {
      location: `http://127.0.0.1:${targetPort}${request.url}`,
      "content-type": "application/json",
    });
    response.end(JSON.stringify(ANSWERS[request.url ?? ""] ?? {}));
  });
  await new Promise<void>((resolve) => cloud.listen(0, "127.0.0.1", resolve));
  const cloudPort = (cloud.address() as AddressInfo).port;
  try {
    const client = new HttpConsentClient(`http://127.0.0.1:${cloudPort}`);
    await assert.rejects(authorize(client), (error: unknown) => {
      assert.ok(error instanceof ConsentUnreachableError);
      assert.equal(error.message.startsWith("Could not verify consent (HTTP 307); the AI call was not made."), true, error.message);
      return true;
    });
    await assert.rejects(client.contentPolicy(), (error: unknown) => {
      assert.ok(error instanceof ConsentUnreachableError);
      assert.match(error.message, /\(HTTP 307\)/);
      return true;
    });
    await client.contentEvents({ digest: "d", engine: "e", blocked: { r: 1 } });
    assert.deepEqual(elsewhere, []);
  } finally {
    cloud.closeAllConnections();
    target.closeAllConnections();
    await new Promise((resolve) => cloud.close(resolve));
    await new Promise((resolve) => target.close(resolve));
  }
});

test("a blocked call report is not resent elsewhere", async () => {
  const cloud = redirectingCloud();
  const client = new HttpConsentClient("https://cloud.test", { fetch: cloud.fetch });
  await client.contentEvents({ digest: "d", engine: "e", blocked: { r: 1 } });
  assert.deepEqual(
    cloud.seen.map((s) => [s.url, s.redirect]),
    [["https://cloud.test/v1/content-events", "manual"]],
  );
});

test("a redirected cloud stops the call before the provider", async () => {
  const sent: unknown[] = [];
  const provider = { chat: { completions: { create: async (body: unknown) => (sent.push(body), { id: "chatcmpl_1" }) } } };
  const cloud = redirectingCloud(307, "/v1/authorize");
  const wrapped = wrap(provider, {
    adapter: new GenericAdapter(loadDescriptors().get("openai")!),
    consentClient: new HttpConsentClient("https://cloud.test", { fetch: cloud.fetch }),
  });
  await assert.rejects(
    wrapped.chat.completions.create({ model: "gpt-4o", messages: [], user_id: "usr_marie_456" } as never),
    ConsentUnreachableError,
  );
  assert.deepEqual(sent, []);
  assert.deepEqual(
    cloud.seen.map((s) => s.url),
    ["https://cloud.test/v1/content-policy", "https://cloud.test/v1/authorize"],
  );
});

test("an opaque answer to a redirect still fails closed, on every route", async () => {
  // Whatever a fetch hands back for "manual" — the 3xx itself, or an opaque
  // response of status 0 — the call fails closed with the same class.
  const opaque = (async () => Response.error()) as typeof fetch;
  const client = new HttpConsentClient("https://cloud.test", { fetch: opaque });
  await assert.rejects(authorize(client), ConsentUnreachableError);
  await assert.rejects(client.contentPolicy(), ConsentUnreachableError);
  await client.contentEvents({ digest: "d", engine: "e", blocked: { r: 1 } });
});
