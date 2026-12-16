import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shopify } from "../src/providers/shopify.js";
import { bytes, expectCode, hmacB64 } from "./util.js";

const body = '{"id":1}';
const NOW = new Date("2026-06-01T12:00:00.000Z");
const headers = (triggeredAt?: string) => {
  const h = new Headers({ "x-shopify-hmac-sha256": hmacB64("k", body), "x-shopify-webhook-id": "w", "x-shopify-topic": "t" });
  if (triggeredAt !== undefined) h.set("x-shopify-triggered-at", triggeredAt);
  return h;
};
const at = (offsetSeconds: number) => new Date(NOW.getTime() + offsetSeconds * 1000).toISOString();
const run = (p: ReturnType<typeof shopify>, triggeredAt?: string) => p.verify({ headers: headers(triggeredAt), body: bytes(body), now: NOW });

describe("shopify: X-Shopify-Triggered-At", () => {
  it("is exposed as the delivery timestamp when present", () => {
    assert.equal(run(shopify({ secrets: "k" }), "2026-05-31T10:00:00Z").timestamp?.toISOString(), "2026-05-31T10:00:00.000Z");
  });
  it("leaves the timestamp out when the header is absent", () => {
    assert.equal(run(shopify({ secrets: "k" })).timestamp, undefined);
  });
  it("ignores an unparsable value when no age limit is set", () => {
    const d = run(shopify({ secrets: "k" }), "yesterday-ish");
    assert.equal(d.timestamp, undefined);
    assert.equal(d.id, "w");
  });
  it("does not reject old deliveries by default", () => {
    assert.equal(run(shopify({ secrets: "k" }), "2020-01-01T00:00:00Z").id, "w");
  });

  describe("with maxAgeSeconds", () => {
    const p = shopify({ secrets: "k", maxAgeSeconds: 600 });
    it("accepts a fresh delivery", () => assert.equal(run(p, at(-5)).id, "w"));
    it("accepts exactly at the limit", () => assert.equal(run(p, at(-600)).id, "w"));
    it("rejects one second past the limit", () => expectCode(() => run(p, at(-601)), "timestamp_outside_tolerance"));
    it("rejects a timestamp too far in the future", () => expectCode(() => run(p, at(601)), "timestamp_outside_tolerance"));
    it("accepts a little clock skew", () => assert.equal(run(p, at(30)).id, "w"));
    it("rejects a missing header as malformed", () => expectCode(() => run(p), "malformed"));
    it("rejects an unparsable header as malformed", () => expectCode(() => run(p, "not a date"), "malformed"));
    it("checks the signature first", () => {
      const bad = new Headers(headers(at(-99_999)));
      bad.set("x-shopify-hmac-sha256", hmacB64("other", body));
      expectCode(() => p.verify({ headers: bad, body: bytes(body), now: NOW }), "signature_invalid");
    });
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      it(`refuses maxAgeSeconds ${bad}`, () => assert.throws(() => shopify({ secrets: "k", maxAgeSeconds: bad }), TypeError));
    }
    it("accepts maxAgeSeconds 0 for an exact timestamp", () => {
      assert.equal(run(shopify({ secrets: "k", maxAgeSeconds: 0 }), NOW.toISOString()).id, "w");
    });
  });
});
