import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shopify } from "../src/providers/shopify.js";
import { NOW, bytes, expectCode, hmacB64, hmacHex } from "./util.js";

const SECRET = "hush";
const body = '{"id":820982911946154508,"email":"jon@example.com"}';
// Computed independently with Python's hmac module, not with the code under test.
const REFERENCE_SIGNATURE = "D0UMXmhjwBRi4y66TmhJrDlhQABD7zI2fm3p6/QLMo8=";

const provider = shopify({ secrets: SECRET });
const verify = (headers: Record<string, string>, payload: string | Uint8Array = body, p = provider) =>
  p.verify({ headers: new Headers(headers), body: typeof payload === "string" ? bytes(payload) : payload, now: NOW });

const good = (extra: Record<string, string> = {}): Record<string, string> => ({
  "X-Shopify-Hmac-Sha256": hmacB64(SECRET, body),
  "X-Shopify-Webhook-Id": "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043",
  "X-Shopify-Topic": "orders/create",
  ...extra,
});

describe("shopify provider", () => {
  it("agrees with an independently computed reference signature", () => {
    assert.equal(hmacB64(SECRET, body), REFERENCE_SIGNATURE);
    const d = verify({ ...good(), "X-Shopify-Hmac-Sha256": REFERENCE_SIGNATURE });
    assert.equal(d.id, "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043");
  });

  it("returns the webhook id, the topic and the provider name", () => {
    const d = verify(good());
    assert.equal(d.provider, "shopify");
    assert.equal(d.topic, "orders/create");
    assert.equal(d.secretIndex, 0);
  });

  it("collects the optional headers as meta", () => {
    const d = verify(
      good({ "X-Shopify-Shop-Domain": "example.myshopify.com", "X-Shopify-API-Version": "2025-01", "X-Shopify-Event-Id": "evt-1" }),
    );
    assert.deepEqual(d.meta, { shopDomain: "example.myshopify.com", apiVersion: "2025-01", eventId: "evt-1" });
  });

  it("leaves meta empty when the optional headers are absent", () => assert.deepEqual(verify(good()).meta, {}));

  it("reads headers case-insensitively", () => {
    const d = verify({
      "x-shopify-hmac-sha256": hmacB64(SECRET, body),
      "x-shopify-webhook-id": "id",
      "x-shopify-topic": "products/update",
    });
    assert.equal(d.topic, "products/update");
  });

  const rejects: Array<[string, () => unknown, string]> = [
    ["a missing signature", () => verify({ "X-Shopify-Webhook-Id": "i", "X-Shopify-Topic": "t" }), "signature_missing"],
    ["an empty signature", () => verify(good({ "X-Shopify-Hmac-Sha256": "" })), "signature_missing"],
    ["the wrong secret", () => verify(good({ "X-Shopify-Hmac-Sha256": hmacB64("nope", body) })), "signature_invalid"],
    ["a tampered body", () => verify(good(), body.replace("jon", "bob")), "signature_invalid"],
    ["a body with a trailing space", () => verify(good(), `${body} `), "signature_invalid"],
    ["a hex signature instead of base64", () => verify(good({ "X-Shopify-Hmac-Sha256": hmacHex(SECRET, body) })), "signature_invalid"],
    ["base64 without padding", () => verify(good({ "X-Shopify-Hmac-Sha256": hmacB64(SECRET, body).replace(/=+$/, "") })), "signature_invalid"],
    ["a truncated signature", () => verify(good({ "X-Shopify-Hmac-Sha256": hmacB64(SECRET, body).slice(0, 20) })), "signature_invalid"],
    ["an empty body that was signed for another body", () => verify(good(), ""), "signature_invalid"],
    ["a missing webhook id", () => verify(good({ "X-Shopify-Webhook-Id": "" })), "malformed"],
    ["a missing topic", () => verify(good({ "X-Shopify-Topic": "" })), "malformed"],
  ];
  for (const [name, run, code] of rejects) {
    it(`rejects ${name} with ${code}`, () => expectCode(run, code as never));
  }

  it("checks the signature before the other headers", () => {
    expectCode(() => verify({ "X-Shopify-Hmac-Sha256": hmacB64("nope", body) }), "signature_invalid");
  });

  describe("secret rotation", () => {
    const rotating = shopify({ secrets: ["next", "current"] });
    it("accepts both secrets", () => {
      assert.equal(verify(good({ "X-Shopify-Hmac-Sha256": hmacB64("next", body) }), body, rotating).secretIndex, 0);
      assert.equal(verify(good({ "X-Shopify-Hmac-Sha256": hmacB64("current", body) }), body, rotating).secretIndex, 1);
    });
    it("rejects an unknown third secret", () => {
      expectCode(() => verify(good({ "X-Shopify-Hmac-Sha256": hmacB64("old", body) }), body, rotating), "signature_invalid");
    });
  });

  it("refuses to be built without a secret", () => assert.throws(() => shopify({ secrets: [] }), TypeError));
});
