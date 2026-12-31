# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.0] - 2026-12-31

### Added

- `onError(error, event)` on `createReceiver`: called for every `5xx` answer, with the original error in `error.cause`. Until now an error thrown by a handler or a store was dropped, although the README said it stayed in the logs.
- Error code `body_incomplete` (`400`).

### Fixed

- A sender that disconnects in the middle of an upload is counted as `rejected` with `400 body_incomplete`, not as a `500 internal_error`, so it no longer looks like a fault in your server.
- A `Request` whose body was already read still gets `500`, but the error now says what went wrong.

## [0.4.1] - 2026-12-29

### Fixed

- Node adapter: a malformed `Host` header or a path such as `//` no longer answers `500` and logs an error; the request is checked like any other. `TRACE` gets `405`. A path that starts with `//` stays a path instead of replacing the host in `request.url`.
- `FileStore`: the file no longer grows for as long as the process runs. It was only cleaned up when it was opened; now it is also rewritten once it holds more than 1000 lines and more than twice the keys in memory.
- `MemoryStore`: `evictedBeforeExpiry` no longer counts keys that had already expired when they were dropped.

## [0.4.0] - 2026-12-26

### Added

- `githubRequest()` in `@lazy-ants/webhook-guard/testing`: a correctly signed GitHub delivery for handler tests.

## [0.3.1] - 2026-12-17

### Fixed

- `FileStore`: a last line without a newline no longer makes the next key and itself unreadable after a restart.

## [0.3.0] - 2026-12-17

### Added

- `github()` provider for `X-Hub-Signature-256` deliveries, tested against the values in GitHub's documentation.

## [0.2.0] - 2026-12-17

### Added

- `standardWebhooks()` provider for the symmetric `v1` scheme of the Standard Webhooks specification, with `standardWebhookRequest` and `signStandardWebhook` test helpers.

## [0.1.0] - 2026-12-16

First release.

### Added

- `createReceiver`: reads the raw body once, verifies it, routes by topic and answers with clear status codes. Works with `Request` and `Response`.
- Providers: `shopify()`, `stripe()` (several `v1` signatures, timestamp tolerance) and `genericHmac()`.
- Constant-time signature comparison against every configured secret, with strict hex and base64 decoding. Secret rotation reports which secret matched.
- Idempotency: `MemoryStore` (TTL, size limit, eviction count) and `FileStore` (JSON Lines, survives restarts). Deliveries are recorded only after the handler succeeded. Parallel copies of one delivery get `409` with `Retry-After`.
- Body size limit, checked from `Content-Length` and while streaming.
- Routing by exact topic, prefix (`orders/*`) or catch-all, with `unhandledTopics: "ack" | "reject"`.
- `onEvent` trace hook that never contains bodies or secrets, and cannot change a response.
- Optional Shopify age limit from `X-Shopify-Triggered-At`.
- `@lazy-ants/webhook-guard/node`: adapter for `node:http`, Express and Connect, plus `FileStore`.
- `@lazy-ants/webhook-guard/testing`: helpers that sign payloads and build requests.
- Three offline examples and CI on Node 20 and 22.

### Known limits

- Signature formats follow public documentation and independently computed reference values. They have not been tested against live Shopify or Stripe endpoints.
- Delivery is at-least-once: a crash between the handler and the store write can run a handler twice.

[0.4.0]: https://github.com/lazy-ants/webhook-guard/releases/tag/v0.4.0
[0.3.1]: https://github.com/lazy-ants/webhook-guard/releases/tag/v0.3.1
[0.3.0]: https://github.com/lazy-ants/webhook-guard/releases/tag/v0.3.0
[0.2.0]: https://github.com/lazy-ants/webhook-guard/releases/tag/v0.2.0
[0.1.0]: https://github.com/lazy-ants/webhook-guard/releases/tag/v0.1.0
