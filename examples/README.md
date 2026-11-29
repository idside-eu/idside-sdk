# Examples

Five programs, in the two languages the SDK ships, that you can run right now:
clone, one setup command, watch a consent-enforced AI call happen and read what
actually left the process.

```
examples/
  python/  wrapped_call.py           a consent-enforced OpenAI call, end to end
           async_wrapped_call.py     the same, on an async client, two users at once
           unnamed_call.py           a call that names nobody: the API key is the subject
           replay_cleaning.py        replaying prompt cleaning on a request that left
  node/    wrapped-call.ts           the same call in TypeScript, with no cast
  .env.example                       what the SDK reads from the environment
```

## What runs, and what does not

**What runs is the SDK.** Resolving the provider from its
[descriptor](../packages/descriptors/), patching the declared call sites,
canonicalising the request and hashing it, consuming the identity, applying the
parameters the decision forces, attaching the certificate to the outgoing request,
deciding blocking-versus-async from the shape of the client you wrapped, and the
transport guard that refuses any body-bearing request that did not go through
enforcement. None of that is simulated.

**Two things are stand-ins, and each example's opening comment says which
(the replay of prompt cleaning has none).**

- **The ID Side cloud.** These examples run without an account, and no ACT
  token can be signed outside the cloud — the
  signing keys live only there, never in this repository. Each example that
  makes a call injects a `consentClient` / `consent_client=` that returns a decision of the
  right shape with an unsigned placeholder token. That injection point is the
  same one the test suites use.
- **The provider's endpoint.** `api.openai.com` is replaced by a stub
  transport, which is what lets these examples *print the outgoing request* —
  the headers and the body, exactly as they left. No provider key, no bill, no
  network. Every key and identifier in these files is fictitious.

**What therefore cannot be shown here:** a real signed certificate, and so a real
`verify_act()` / `verifyAct()` round trip. An example that signed one would need
a private key, and this repository holds none by design — verification is
checked instead against fixed cross-language vectors in both test suites.

**Each example project resolves the SDK from this clone**, so that CI tests the
code beside it. It is one line in `python/pyproject.toml` and one in
`node/package.json`, both marked; in your own project write `idside` or
`@idside/sdk` instead, beside the provider client you already depend on (or
`idside[openai]`, which brings `openai` with it).

## Python

Needs Python 3.10+ and [uv](https://docs.astral.sh/uv/).

```bash
cd examples/python
uv sync
```

### A consent-enforced call, end to end

```console
$ uv run wrapped_call.py
1. The call the developer writes
   client.chat.completions.create(
       model='gpt-4o-mini',
       messages=[{'role': 'user', 'content': 'Summarize my last consultation.'}],
       user_id='usr_marie_456',
   )

2. What ID Side was asked
   provider=openai model=gpt-4o-mini call_site=chat.completions.create
   request_hash=sha256:b3accbf010c27c0d63129c7056f372a02579d48e60825f944ed43b5f1f33b311
   user_id='usr_marie_456' ubt=None
   credential_postures=[]
   ...and nothing else. The prompt is not in this request.

3. What ID Side answered
   consent_state={'training': False, 'retention.conversation': False}
   params_forced={'store': False}   <- the SDK applies it, not you

4. What actually left this process
   POST https://api.openai.com/v1/chat/completions
   X-AI-Consent-Token: act.eyJhbGciOiJFUzI1NiJ9.fake.signature
   body: {"messages":[{"content":"Summarize my last consultation.","role":"user"}],"model":"gpt-4o-mini","store":false}

5. What the provider replied
   'ok'

Three things to read twice:
   - the cloud was given a hash, never the prompt;
   - store=false — ID Side's decision — reached OpenAI's request body;
   - user_id did NOT. The SDK consumed it; the provider never sees it.
```

### The same enforcement, async, for two users at once

`wrap()` asks the client what shape it is — an `AsyncOpenAI` answers by having
coroutine call sites — and that one answer decides both which wrapper each call
site gets and whether the hop to the cloud blocks. This example does not assert
that the hops overlap; it measures them.

```console
$ uv run async_wrapped_call.py
1. wrap() saw an AsyncOpenAI, and chose the async path for everything
   the call sites are awaited, and so is the hop to ID Side

2. Two users, two calls, one event loop
   usr_marie_456  request_hash=sha256:b3accbf010c27c0d63129c7056f372a02579d48e60825f944ed43b5f1f33b311
   usr_paul_789   request_hash=sha256:98ff5d05b5a47fb1ab8bfacc474f58abf65c1b9f92ba44846fd42eca0da457d5

3. The two authorize hops overlapped: True
   a blocking client would have made them queue, one round trip each

4. What left this process (sorted, because the loop decides the order)
   {"messages":[{"content":"Summarize my last consultation.","role":"user"}],"model":"gpt-4o-mini","store":false}
   {"messages":[{"content":"When is my next appointment?","role":"user"}],"model":"gpt-4o-mini","store":false}

   Both carry store=false, which ID Side decided and the SDK applied.
   Neither carries a user_id: it never reaches the provider, so these
   two requests cannot be told apart here except by what was asked.
```

### A call that names nobody

Naming the end user is optional, and most calls name nobody. This one uses the
SDK's real transport to the cloud, so step 2 is the body the SDK actually sent —
with no identity field in it — and only the answer comes from a stand-in. The
SDK accepts `binding: "api_key"` there, on a call that named nobody, and on no
other.

```console
$ uv run unnamed_call.py
1. The call the developer writes — naming nobody
   client.chat.completions.create(
       model='gpt-4o-mini',
       messages=[{'role': 'user', 'content': 'Draft a polite reply to this supplier.'}],
   )

2. What ID Side was asked
   POST /v1/authorize
   body: {"call_site":"chat.completions.create","credential_postures":[],"model":"gpt-4o-mini","provider":"openai","request_hash":"sha256:20054f1d7b16d19ba03b7e9a277122fd655e57511916991a88285f9a3d4b579a"}
   ...no user_id, no ubt: the call names nobody.

3. What ID Side answered
   source='default_policy' legal_basis='legitimate_interest'
   binding='api_key'   <- the subject is the API key
   params_forced={'store': False}

4. What actually left this process
   POST https://api.openai.com/v1/chat/completions
   X-AI-Consent-Token: eyJhbGciOiJFUzI1NiJ9.unsigned-placeholder.signature
   body: {"messages":[{"content":"Draft a polite reply to this supplier.","role":"user"}],"model":"gpt-4o-mini","store":false}

5. What the provider replied
   'ok'

Two things to read twice:
   - no identity left this process, and none was needed: the policy
     applies to every call made with the key;
   - the certificate still carries the basis the organization declared.
```

### Replaying prompt cleaning

When an organization cleans prompts, the SDK masks what its policy names before
a call is hashed and sent, and the certificate names the policy by its digest. A
request the SDK cleaned is a fixed point of that policy, so whoever holds it can
check it offline — this program does, with `verify_clean()` and
`content_policy_digest()`, on a request that was cleaned and on one that was
not. No cloud and no provider are involved. See
[prompt cleaning](../docs/prompt-cleaning.md).

```console
$ uv run replay_cleaning.py
1. The policy the certificate names
   digest: sha256:12ff6a3379afd390146b21f3bbc33f032c4410ca9d279aee56ce7e670e248159
   (compare it with the certificate's before trusting the replay)

2. The request that left
   "Reply to [EMAIL_1], or call [PHONE_1]."
   verify_clean: True
   ...nothing left to mask or block: what left was cleaned.

3. A request with an address left in it
   "Reply to marie.dupont@example.com."
   verify_clean: False
   ...this policy would still mask something: it was not applied.

True says this policy finds nothing more to do, not that the request
held nothing sensitive: cleaning reduces what leaves, it does not find
everything.
```

## Node.js

Needs Node 23.6+ (the examples are TypeScript run in place) and npm. The SDK is
resolved from this clone and npm does not build a `file:` dependency, so build
it first:

```bash
npm --prefix packages/node run build
cd examples/node
npm install
```

### A consent-enforced call, typed

The identity is part of the type: this file compiles under `strict` with no cast
anywhere, `user_id` included, and naming the user twice — `user_id` and `ubt` —
would not compile at all. Running a `.ts` file only strips the types, so the
check that matters is separate:

```bash
npm run typecheck
```

```console
$ node wrapped-call.ts
1. The call the developer writes
   await client.chat.completions.create({
     model: "gpt-4o-mini",
     messages: [{ role: "user", content: "Summarize my last consultation." }],
     user_id: "usr_marie_456",
   });

2. What ID Side was asked
   provider=openai model=gpt-4o-mini callSite=chat.completions.create
   requestHash=sha256:b3accbf010c27c0d63129c7056f372a02579d48e60825f944ed43b5f1f33b311
   userId=usr_marie_456 ubt=undefined
   credentialPostures=[]
   ...and nothing else. The prompt is not in this request.

3. What ID Side answered
   consentState={ training: false, 'retention.conversation': false }
   paramsForced={ store: false }   <- the SDK applies it, not you

4. What actually left this process
   POST https://api.openai.com/v1/chat/completions
   X-AI-Consent-Token: act.eyJhbGciOiJFUzI1NiJ9.fake.signature
   body: {"model":"gpt-4o-mini","messages":[{"role":"user","content":"Summarize my last consultation."}],"store":false}

5. What the provider replied
   "ok"

Three things to read twice:
   - the cloud was given a hash, never the prompt;
   - store=false — ID Side's decision — reached OpenAI's request body;
   - user_id did NOT. The SDK consumed it; the provider never sees it.
```

## One payload, one hash, two languages

The Python and Node examples send the same model and the same prompt, and print
the same `request_hash`:

```
sha256:b3accbf010c27c0d63129c7056f372a02579d48e60825f944ed43b5f1f33b311
```

The request *bodies* they print are ordered differently, because each provider
SDK serialises its own way. The hash is not, because ID Side canonicalises the
request ([JCS, RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)) before hashing
it. That is what lets an auditor recompute the hash from your request, in
whatever language they like, and check it against the certificate.

## Going live

Two lines in `wrapped_call.py`, once you have an ID Side account and a provider
key (the same change in the others: drop the stub transport and the injected
consent client):

```diff
-        OpenAI(
-            api_key="sk-test-not-a-real-key",
-            http_client=httpx.Client(transport=httpx.MockTransport(openai_stub)),
-        ),
-        consent_client=FakeCloud(),
+        OpenAI(),                    # reads OPENAI_API_KEY
+                                     # and IDSIDE_API_KEY for the cloud
```

Everything else in the file — the call, the identity — is
already what you would ship. The environment variables are in
[`.env.example`](./.env.example); the [Python](../docs/quickstart-python.md) and
[Node](../docs/quickstart-node.md) quickstarts cover the rest, including the
errors worth catching and how to read the journal.

## Keeping these honest

An example nothing runs rots exactly like the documentation around it, so CI
runs all five on every pull request and diffs their output against the
`console` blocks above, character for character —
`scripts/check_docs_examples.sh`, the same script that does it for the
quickstarts. A new example is a file, a `console` block here, and one line in
that script.
