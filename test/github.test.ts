import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryStore, createReceiver, github } from "../src/index.js";

// Test values published in GitHub's "Validating webhook deliveries" page.
const SECRET = "It's a Secret to Everybody";
const BODY = "Hello, World!";
const SIGNATURE = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

const headers = (over: Record<string, string> = {}) =>
  new Headers({ "x-hub-signature-256": SIGNATURE, "x-github-delivery": "72d3162e", "x-github-event": "push", ...over });

const verify = (over: Record<string, string> = {}, body = BODY, secrets: string | string[] = SECRET) =>
  github({ secrets }).verify({ headers: headers(over), body: new TextEncoder().encode(body), now: new Date() });

const rejects = (run: () => unknown, code: string) => assert.throws(run, (err: { code?: string }) => err.code === code);

test("accepts GitHub's published test values", () => {
  assert.deepEqual(verify(), { provider: "github", id: "72d3162e", topic: "push", secretIndex: 0, meta: {} });
  assert.deepEqual(verify({ "x-github-hook-id": "42" }).meta, { hookId: "42" });
  assert.equal(verify({}, BODY, ["other", SECRET]).secretIndex, 1);
});

test("rejects a changed body, a wrong prefix and the legacy SHA-1 header alone", () => {
  rejects(() => verify({}, "Hello, World?"), "signature_invalid");
  rejects(() => verify({ "x-hub-signature-256": SIGNATURE.slice(7) }), "signature_invalid");
  rejects(() => verify({ "x-hub-signature-256": "", "x-hub-signature": "sha1=abc" }), "signature_missing");
});

test("requires the delivery and event headers", () => {
  rejects(() => verify({ "x-github-delivery": "" }), "malformed");
  rejects(() => verify({ "x-github-event": "" }), "malformed");
});

test("routes by event and handles a redelivery once", async () => {
  let calls = 0;
  const receiver = createReceiver({
    provider: github({ secrets: SECRET }),
    store: new MemoryStore(),
    handlers: { push: () => void calls++ },
  });
  const request = () => new Request("https://example.test/hooks", { method: "POST", headers: headers(), body: BODY });

  assert.deepEqual(await (await receiver.handle(request())).json(), { status: "processed" });
  assert.deepEqual(await (await receiver.handle(request())).json(), { status: "duplicate" });
  assert.equal(calls, 1);
});
