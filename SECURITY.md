# Security policy

## Supported versions

The latest release receives security fixes.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting: open the **Security** tab of this repository and choose **Report a vulnerability**.

Include the version, what you sent and what happened. You can expect an acknowledgement within a few working days.

## What counts

`webhook-guard` sits in front of handlers that move money and stock, so these are security relevant:

- **Verification bypasses.** Any request that reaches a handler without a valid signature, including through odd encodings of the signature (case, padding, whitespace, extra characters), duplicate or oddly cased headers, a timestamp that is not covered by the signature, or a body that differs from the signed bytes.
- **Timing leaks.** A comparison whose duration depends on how much of a signature matched, or on which configured secret matched.
- **Replay and duplicate handling.** Ways to make a handler run twice for one delivery id, to mark a delivery as processed when it was not, or to block a real delivery with a forged one.
- **Resource limits.** Ways around the body size limit, or unbounded memory growth in `MemoryStore` or `FileStore`.
- **Information leaks.** Secrets, bodies or internal error messages in a response, a trace event or a log line.

## Out of scope

- Handlers that are not idempotent. The library is at-least-once and says so.
- Anything that needs the signing secret to be known to the attacker.
- Behaviour of a sender that differs from its public documentation. Report it as an ordinary bug, with the sender's documentation attached.
