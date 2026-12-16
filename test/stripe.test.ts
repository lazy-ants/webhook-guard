import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { stripe } from "../src/providers/stripe.js";
import { bytes, expectCode } from "./util.js";

const SECRET = "whsec_test_secret";
const T = 1_700_000_000;
const NOW = new Date(T * 1000);
const body = '{"id":"evt_1Nxyz","type":"payment_intent.succeeded","livemode":false}';
// Computed independently with Python's hmac module, not with the code under test.
const REFERENCE_SIGNATURE = "23b1f91fb2e3d69390dd1b5c9d7629bc34d9bed053cb1efa572847028d22818f";

const sign = (secret: string, payload: string | Uint8Array, t = T) =>
  createHmac("sha256", secret).update(`${t}.`).update(payload).digest("hex");
const header = (t = T, ...sigs: string[]) => `t=${t},${sigs.map((s) => `v1=${s}`).join(",")}`;

function verify(h: string | null, payload: string | Uint8Array = body, now = NOW, p = stripe({ secrets: SECRET })) {
  const headers = new Headers(h === null ? {} : { "Stripe-Signature": h });
  return p.verify({ headers, body: typeof payload === "string" ? bytes(payload) : payload, now });
}

describe("stripe provider", () => {
  it("agrees with an independently computed reference signature", () => {
    assert.equal(sign(SECRET, body), REFERENCE_SIGNATURE);
    assert.equal(verify(header(T, REFERENCE_SIGNATURE)).id, "evt_1Nxyz");
  });

  it("returns the event id, type, time and meta", () => {
    const d = verify(header(T, sign(SECRET, body)));
    assert.equal(d.provider, "stripe");
    assert.equal(d.id, "evt_1Nxyz");
    assert.equal(d.topic, "payment_intent.succeeded");
    assert.equal(d.timestamp?.getTime(), T * 1000);
    assert.deepEqual(d.meta, { livemode: "false" });
    assert.equal(d.secretIndex, 0);
  });

  it("collects account and API version into meta", () => {
    const payload = '{"id":"evt_2","type":"charge.refunded","livemode":true,"account":"acct_1","api_version":"2025-01-27"}';
    const d = verify(header(T, sign(SECRET, payload)), payload);
    assert.deepEqual(d.meta, { livemode: "true", account: "acct_1", apiVersion: "2025-01-27" });
  });

  describe("signature", () => {
    const cases: Array<[string, () => unknown, string]> = [
      ["a missing header", () => verify(null), "signature_missing"],
      ["the wrong secret", () => verify(header(T, sign("whsec_other", body))), "signature_invalid"],
      ["a tampered body", () => verify(header(T, sign(SECRET, body)), body.replace("succeeded", "failed__")), "signature_invalid"],
      ["a body with a trailing newline", () => verify(header(T, sign(SECRET, body)), `${body}\n`), "signature_invalid"],
      ["a signature made for another timestamp", () => verify(header(T, sign(SECRET, body, T + 1))), "signature_invalid"],
      ["a header timestamp changed after signing", () => verify(header(T + 1, sign(SECRET, body))), "signature_invalid"],
      ["a signature of the wrong length", () => verify(header(T, sign(SECRET, body).slice(0, 60))), "signature_invalid"],
      ["a signature that is not hex", () => verify(header(T, "x".repeat(64))), "signature_invalid"],
      ["only a v0 signature", () => verify(`t=${T},v0=${sign(SECRET, body)}`), "signature_invalid"],
      ["a malformed header", () => verify("garbage"), "malformed"],
      ["a header without a timestamp", () => verify(`v1=${sign(SECRET, body)}`), "malformed"],
    ];
    for (const [name, run, code] of cases) {
      it(`rejects ${name} with ${code}`, () => expectCode(run, code as never));
    }

    it("accepts when one of several v1 values is valid", () => {
      assert.equal(verify(header(T, "0".repeat(64), sign(SECRET, body))).id, "evt_1Nxyz");
    });

    it("ignores a v1 that is not hex when another one is valid", () => {
      assert.equal(verify(header(T, "zz", sign(SECRET, body))).id, "evt_1Nxyz");
    });

    it("signs the raw bytes, not a re-serialised object", () => {
      const spaced = '{ "id": "evt_9", "type": "ping" }';
      assert.equal(verify(header(T, sign(SECRET, spaced)), spaced).id, "evt_9");
      expectCode(() => verify(header(T, sign(SECRET, spaced)), JSON.stringify(JSON.parse(spaced))), "signature_invalid");
    });
  });

  describe("timestamp tolerance", () => {
    const at = (offsetSeconds: number, tolerance?: number | null) => {
      const p = tolerance === undefined ? stripe({ secrets: SECRET }) : stripe({ secrets: SECRET, toleranceSeconds: tolerance });
      return verify(header(T, sign(SECRET, body)), body, new Date((T + offsetSeconds) * 1000), p);
    };

    it("accepts a delivery received right away", () => assert.equal(at(0).id, "evt_1Nxyz"));
    it("accepts exactly at the default 300 seconds", () => assert.equal(at(300).id, "evt_1Nxyz"));
    it("rejects 301 seconds after signing", () => expectCode(() => at(301), "timestamp_outside_tolerance"));
    it("rejects an old replay", () => expectCode(() => at(86_400), "timestamp_outside_tolerance"));
    it("accepts a clock that runs 300 seconds ahead", () => assert.equal(at(-300).id, "evt_1Nxyz"));
    it("rejects a timestamp from the future", () => expectCode(() => at(-301), "timestamp_outside_tolerance"));
    it("honours a stricter tolerance", () => {
      assert.equal(at(10, 10).id, "evt_1Nxyz");
      expectCode(() => at(11, 10), "timestamp_outside_tolerance");
    });
    it("honours a tolerance of zero", () => {
      assert.equal(at(0, 0).id, "evt_1Nxyz");
      expectCode(() => at(1, 0), "timestamp_outside_tolerance");
    });
    it("can be switched off with null", () => assert.equal(at(10_000_000, null).id, "evt_1Nxyz"));

    it("checks the signature before the timestamp", () => {
      const p = stripe({ secrets: SECRET });
      expectCode(() => verify(header(T, sign("whsec_other", body)), body, new Date((T + 99_999) * 1000), p), "signature_invalid");
    });

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      it(`refuses the tolerance ${bad}`, () => assert.throws(() => stripe({ secrets: SECRET, toleranceSeconds: bad }), TypeError));
    }
  });

  describe("secret rotation", () => {
    const rotating = stripe({ secrets: ["whsec_new", "whsec_old"] });
    it("accepts the new secret", () => {
      assert.equal(verify(header(T, sign("whsec_new", body)), body, NOW, rotating).secretIndex, 0);
    });
    it("accepts the old secret", () => {
      assert.equal(verify(header(T, sign("whsec_old", body)), body, NOW, rotating).secretIndex, 1);
    });
    it("accepts a header that carries both signatures", () => {
      const d = verify(header(T, sign("whsec_old", body), sign("whsec_new", body)), body, NOW, rotating);
      assert.equal(d.secretIndex, 0);
    });
    it("rejects a retired secret", () => {
      expectCode(() => verify(header(T, sign("whsec_retired", body)), body, NOW, rotating), "signature_invalid");
    });
  });

  describe("event body", () => {
    const signed = (payload: string | Uint8Array) => header(T, sign(SECRET, payload));
    const bad: Array<[string, string | Uint8Array]> = [
      ["invalid JSON", "{not json"],
      ["a JSON array", "[1,2]"],
      ["a JSON string", '"hello"'],
      ["null", "null"],
      ["an event without an id", '{"type":"x"}'],
      ["an event with a numeric id", '{"id":5,"type":"x"}'],
      ["an event with an empty id", '{"id":"","type":"x"}'],
      ["an event without a type", '{"id":"evt"}'],
      ["an event with an empty type", '{"id":"evt","type":""}'],
      ["invalid UTF-8", Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d])],
      ["an empty body", ""],
    ];
    for (const [name, payload] of bad) {
      it(`rejects a correctly signed ${name} as malformed`, () => expectCode(() => verify(signed(payload), payload), "malformed"));
    }
  });

  it("refuses to be built without a secret", () => assert.throws(() => stripe({ secrets: [] }), TypeError));
});
