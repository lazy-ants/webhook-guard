import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryStore, createReceiver, standardWebhooks } from "../src/index.js";
import type { StandardWebhooksOptions } from "../src/index.js";
import { signStandardWebhook, standardWebhookRequest } from "../src/testing.js";

// Reference values computed independently with Python's hmac module.
const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const TS = 1614265330;
const BODY = '{"test": 2432232314}';
const SIGNATURE = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

const headers = (over: Record<string, string> = {}) =>
  new Headers({ "webhook-id": ID, "webhook-timestamp": String(TS), "webhook-signature": SIGNATURE, ...over });

function verify(over: Record<string, string> = {}, options: Partial<StandardWebhooksOptions> = {}, body = BODY, nowSeconds = TS) {
  return standardWebhooks({ secrets: SECRET, ...options }).verify({
    headers: headers(over),
    body: new TextEncoder().encode(body),
    now: new Date(nowSeconds * 1000),
  });
}

const rejects = (run: () => unknown, code: string) => assert.throws(run, (err: { code?: string }) => err.code === code);

test("accepts the reference signature and reports id, timestamp and default topic", () => {
  const delivery = verify();
  assert.equal(delivery.id, ID);
  assert.equal(delivery.topic, "message");
  assert.equal(delivery.timestamp?.getTime(), TS * 1000);
  assert.equal(delivery.secretIndex, 0);
});

test("the test helper produces the reference signature", () => {
  assert.equal(signStandardWebhook(SECRET, ID, BODY, TS), SIGNATURE);
});

test("accepts the secret without prefix or as raw bytes, and reports which secret matched", () => {
  assert.equal(verify({}, { secrets: SECRET.slice(6) }).id, ID);
  assert.equal(verify({}, { secrets: Buffer.from(SECRET.slice(6), "base64") }).id, ID);
  assert.equal(verify({}, { secrets: ["whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", SECRET] }).secretIndex, 1);
});

test("finds a v1 signature among several and ignores other versions", () => {
  assert.equal(verify({ "webhook-signature": `v1a,xxxx v1,AAAA ${SIGNATURE}` }).id, ID);
  rejects(() => verify({ "webhook-signature": SIGNATURE.replace("v1,", "v2a,") }), "signature_invalid");
});

test("rejects a changed body, id or timestamp", () => {
  rejects(() => verify({}, {}, BODY + " "), "signature_invalid");
  rejects(() => verify({ "webhook-id": "msg_other" }), "signature_invalid");
  rejects(() => verify({ "webhook-timestamp": String(TS + 1) }), "signature_invalid");
});

test("applies the timestamp tolerance in both directions, and null switches it off", () => {
  assert.equal(verify({}, {}, BODY, TS + 300).id, ID);
  rejects(() => verify({}, {}, BODY, TS + 301), "timestamp_outside_tolerance");
  rejects(() => verify({}, {}, BODY, TS - 301), "timestamp_outside_tolerance");
  assert.equal(verify({}, { toleranceSeconds: null }, BODY, TS + 10_000).id, ID);
});

test("classifies missing and malformed headers", () => {
  rejects(() => verify({ "webhook-signature": "" }), "signature_missing");
  rejects(() => verify({ "webhook-id": "" }), "malformed");
  rejects(() => verify({ "webhook-timestamp": "" }), "malformed");
  rejects(() => verify({ "webhook-timestamp": "1.5" }), "malformed");
});

test("rejects bad configuration without echoing the secret", () => {
  assert.throws(() => standardWebhooks({ secrets: "whsec_not base64!" }), (err: Error) => err instanceof TypeError && !err.message.includes("not base64!"));
  assert.throws(() => standardWebhooks({ secrets: "whsec_" }), TypeError);
  assert.throws(() => standardWebhooks({ secrets: SECRET, toleranceSeconds: -1 }), TypeError);
});

test("routes by payload type and handles a redelivery once", async () => {
  const seen: string[] = [];
  const receiver = createReceiver({
    provider: standardWebhooks({ secrets: SECRET }),
    store: new MemoryStore(),
    handlers: { "contact.*": (event) => void seen.push(event.topic) },
  });
  const request = () => standardWebhookRequest({ secret: SECRET, id: "msg_1", body: { type: "contact.created" } });

  assert.deepEqual(await (await receiver.handle(request())).json(), { status: "processed" });
  assert.deepEqual(await (await receiver.handle(request())).json(), { status: "duplicate" });
  assert.deepEqual(seen, ["contact.created"]);
});
