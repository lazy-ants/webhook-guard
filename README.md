# webhook-guard

[![CI](https://github.com/lazy-ants/webhook-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/lazy-ants/webhook-guard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Receive commerce webhooks safely in TypeScript. `webhook-guard` checks the signature over the **raw body**, turns away replays and duplicates, caps the body size, and tells the sender to retry when your handler fails. It has no runtime dependencies and works with the standard `Request` and `Response` objects, so it runs on Node 20+ and on any runtime that speaks the Fetch API.

```ts
import { MemoryStore, createReceiver, shopify } from "@lazy-ants/webhook-guard";

const receiver = createReceiver({
  provider: shopify({ secrets: process.env.SHOPIFY_SECRET! }),
  store: new MemoryStore(),
  handlers: {
    "orders/create": async (event) => {
      const order = event.json<{ id: number }>();
      await createOrder(order.id);
    },
  },
});

// Any Fetch-style runtime: (request: Request) => Promise<Response>
export default { fetch: (request: Request) => receiver.handle(request) };
```

## Why

Webhooks are how a store learns that an order was paid or a product changed, and a receiver that gets them wrong loses or doubles real money. The failures are always the same:

- **The body was parsed before it was verified.** A signature covers exact bytes. `JSON.parse` followed by `JSON.stringify` changes key order, whitespace and number formatting, so the check fails, or someone "fixes" it by skipping the check. `webhook-guard` reads the bytes once, verifies them, and only then hands you the body.
- **The comparison leaks timing.** Signatures are compared in constant time, against every configured secret, so response time does not reveal which byte differed or which secret matched.
- **Senders deliver more than once.** Retries, timeouts and network splits mean the same webhook arrives twice, sometimes at the same moment. Each delivery id is processed once, and a parallel copy gets `409` with `Retry-After` instead of racing the first.
- **Secrets have to rotate.** Pass several secrets and both work until the old one is retired. The event tells you which one matched.
- **Handlers fail.** When your code throws, the sender gets `500` and retries. A delivery is remembered only after the handler succeeded.
- **Anyone can post to a public URL.** Wrong method, oversized body, missing or forged signature: all refused before your code runs.

## Install

The package is not on npm yet. Install it from GitHub:

```
npm install github:lazy-ants/webhook-guard#v0.5.0
```

It has no runtime dependencies. It needs Node 20 or newer.

## Providers

| Provider | Header | What is signed | Delivery id | Topic |
| --- | --- | --- | --- | --- |
| `shopify()` | `X-Shopify-Hmac-Sha256`, base64 | the raw body | `X-Shopify-Webhook-Id` | `X-Shopify-Topic` |
| `stripe()` | `Stripe-Signature: t=…,v1=…` | `{t}.{raw body}` | event `id` | event `type` |
| `standardWebhooks()` | `webhook-signature: v1,…`, base64 | `{webhook-id}.{webhook-timestamp}.{raw body}` | `webhook-id` | payload `type`, else `message` |
| `github()` | `X-Hub-Signature-256: sha256=…`, hex | the raw body | `X-GitHub-Delivery` | `X-GitHub-Event` |
| `genericHmac()` | any header you name | the raw body | a function you give | a function you give |

`stripe()` follows the documented Stripe scheme: it accepts several `v1` signatures, ignores other schemes, and rejects timestamps more than 300 seconds from now (`toleranceSeconds`, or `null` to switch the check off). It reads the id and type from the body only after the signature has been verified.

`standardWebhooks()` implements the symmetric `v1` scheme of the [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) specification. Give it the `whsec_…` secret; several space separated signatures and a 300 second timestamp tolerance are handled. The asymmetric (ed25519) scheme is not supported.

```ts
standardWebhooks({ secrets: process.env.WEBHOOK_SECRET! });
```

`github()` follows GitHub's documented scheme and ignores the older SHA-1 header. A redelivery keeps its `X-GitHub-Delivery`, so the idempotency store skips it once it has been handled. GitHub signs only the body, not the headers: someone who captured a delivery could resend it with another delivery id, so keep the endpoint on HTTPS and make handlers safe to repeat.

`genericHmac()` covers senders with a plain HMAC-SHA256 scheme: choose the header, `hex` or `base64`, and an optional prefix such as `sha256=`.

```ts
genericHmac({
  secrets: [process.env.NEW_SECRET!, process.env.OLD_SECRET!],
  signatureHeader: "x-signature",
  prefix: "sha256=",
  deliveryId: ({ headers }) => headers.get("x-delivery-id") ?? undefined,
  topic: ({ headers }) => headers.get("x-event") ?? undefined,
});
```

For Shopify, `maxAgeSeconds` optionally rejects deliveries whose `X-Shopify-Triggered-At` is too old. It is off by default, because Shopify retries keep their original time and the idempotency store is the replay defence that matters there.

## Handlers and routing

A handler key is an exact topic, a prefix ending in `*`, or `*`. The most specific match wins: exact, then the longest prefix, then `*`.

```ts
handlers: {
  "orders/create": onOrderCreated,
  "orders/*": onAnyOtherOrderEvent,
  "*": onEverythingElse,
},
unhandledTopics: "ack", // "reject" answers 422 instead, so a missing handler is noticed
```

A handler receives a `WebhookEvent`: `id`, `topic`, `provider`, `receivedAt`, `timestamp` (when the sender says the event happened), `headers`, `rawBody` (bytes), `text()`, `json()`, `meta` (for example `shopDomain`) and `secretIndex`.

## What the sender sees

| Situation | Status | Body |
| --- | --- | --- |
| Handled | `200` | `{"status":"processed"}` |
| Already processed | `200` | `{"status":"duplicate"}` |
| Topic without a handler | `200` | `{"status":"ignored"}` (`422` with `unhandledTopics: "reject"`) |
| Not `POST` | `405` | `Allow: POST` |
| Body over the limit (1 MiB by default) | `413` | checked from `Content-Length` and while streaming |
| Upload broke off before the end | `400` | `{"error":"body_incomplete", …}` |
| Signature missing, wrong or expired | `401` | `{"error":"signature_invalid", …}` |
| Required headers or event fields missing | `400` | `{"error":"malformed", …}` |
| Same delivery still running | `409` | `Retry-After: 1` |
| Handler threw | `500` | `{"error":"handler_failed","message":"internal error"}` |
| Idempotency store failed | `500` | `{"error":"store_failed", …}` |

Messages for `5xx` answers are always generic. Pass [`onError`](#observability) to get the cause: without it, what your handler threw is not logged anywhere.

## Idempotency

Pass a `store` and each delivery is processed at most once per `idempotencyTtlMs` (7 days by default). The key is `{provider}:{delivery id}`, and it is written only after the handler succeeds.

- `MemoryStore`: process-local, with a TTL and a size limit (10 000 keys by default). When it is full it drops expired keys first and then the oldest. `evictedBeforeExpiry` counts live keys it had to drop; if it is not zero, raise `maxEntries`.
- `FileStore` (from `@lazy-ants/webhook-guard/node`): the same, kept in a JSON Lines file so it survives restarts. Expired keys are cleaned out of the file when it is opened and again as it grows. One process should own a given file.
- Your own: implement `{ has(key), add(key, ttlMs) }` on top of Redis or SQL when several processes receive webhooks. Both methods may return promises.

**This is at-least-once, not exactly-once.** If the process dies after your handler finished and before the key was written, the sender retries and the handler runs again. Make handlers idempotent where it matters (for example, write the order with a unique constraint on the sender's id), and treat the store as the fast path that stops repeats.

## Node, Express and Connect

```ts
import { createServer } from "node:http";
import { createNodeHandler } from "@lazy-ants/webhook-guard/node";

createServer(createNodeHandler(receiver)).listen(3000);

// Express: use a raw body parser on this route only.
app.post("/webhooks/shopify", express.raw({ type: "*/*" }), createNodeHandler(receiver));
```

The adapter streams the request, so the size limit applies before the whole body is read. If a body parser such as `express.json()` already consumed the request, the adapter refuses with a clear error: by then the exact bytes are gone and a signature can no longer be checked.

## Observability

`onEvent` is called once per request with the outcome (`processed`, `duplicate`, `in_flight`, `ignored`, `rejected`, `handler_failed`, `store_failed`), the status, the error code and, for verified deliveries, the provider, id, topic and the index of the secret that matched. It never contains the body or a secret. Errors thrown by the hook are ignored so logging cannot change the answer.

```ts
onEvent: (e) => logger.info(e, "webhook"),
```

`onError` is called for every request that the receiver answers with a `5xx`. `error.cause` is the original error from your handler or store, and the second argument is the same event that `onEvent` gets. Unlike `onEvent`, it can carry whatever your own code put into an error message.

```ts
onError: (error, e) => logger.error({ err: error.cause ?? error, id: e.id, topic: e.topic }, error.message),
```

## Testing your handlers

```ts
import { shopifyRequest, stripeRequest } from "@lazy-ants/webhook-guard/testing";

const response = await receiver.handle(
  shopifyRequest({ secret: "test", topic: "orders/create", body: { id: 1 } }),
);
```

`githubRequest`, `standardWebhookRequest`, `signShopify`, `signStripe`, `signStandardWebhook` and `signHmac` are there too. They are meant for tests, not for production code.

## Examples

Three offline examples run with no network and no accounts:

```
npm install
npm run examples
```

They live in [`examples/`](examples): a Shopify order webhook, Stripe-style payments with secret rotation and replay protection, and a real HTTP server with a file-backed store.

## Limits

- Signature formats follow the providers' public documentation and are checked against independently computed reference values. They have **not** been tested against live Shopify or Stripe endpoints.
- It is not a Shopify or Stripe SDK. It verifies and routes deliveries; it does not parse event payloads into typed objects.
- Tested on Node 20 and 22. Other Fetch runtimes should work for the core, but only Node is tested. `FileStore` and the HTTP adapter need Node.
- JSON numbers above 2^53 lose precision in `event.json()`. Read `event.text()` if you need exact ids.
- `MemoryStore` and `FileStore` serve one process. Use a shared store for several.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

MIT © Lazy Ants
