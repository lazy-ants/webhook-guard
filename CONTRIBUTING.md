# Contributing

Thanks for helping. This library is small on purpose: it should stay dependency-free, easy to audit and well tested.

## Setup

```
git clone https://github.com/lazy-ants/webhook-guard
cd webhook-guard
npm ci
npm run typecheck && npm test && npm run build && npm run examples
```

You need Node 20 or newer. There are no runtime dependencies, and adding one needs a strong reason.

## Adding a provider

1. A provider is `{ name, verify(input) }` in `src/providers`. `verify` is synchronous, pure, and throws a `WebhookError` when the delivery cannot be trusted.
2. Check the signature **before** you read anything else from the request, and compare with `findMatchingSecret` so every secret is checked in constant time.
3. Return the delivery id and the topic. A signed delivery without them is `malformed`, not `signature_invalid`.
4. Add a reference test: a signature computed outside this code base (for example with Python's `hmac`) for a fixed secret and body. A test that only checks the code against itself proves nothing.
5. Cover the wrong secret, a changed body, a truncated signature, a signature in the wrong encoding, missing headers, and secret rotation.
6. Document the header, what is signed, and how the id and topic are read in the README table. If you have not tested against the real sender, say so in the limits.

## Tests

- Tests use `node:test`. They must not contact the network except a local server on `127.0.0.1`.
- Keep tests deterministic: inject the clock, do not sleep.
- A bug fix comes with a test that fails without it.
- `npm run typecheck` runs with `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Keep it clean.

## Style

- Small commits with a conventional prefix: `feat`, `fix`, `test`, `docs`, `ci`, `chore`.
- Public behaviour (status codes, headers, options) is documented in the README. Change both together.
- Never put a request body, a signature or a secret into an error message or a trace event.

## Reporting problems

Open an issue with the request you sent (secrets removed), the response you got and what you expected. For a security problem, see [SECURITY.md](SECURITY.md) instead.
