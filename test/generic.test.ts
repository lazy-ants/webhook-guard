import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { genericHmac } from "../src/providers/generic.js";
import { NOW, bytes, expectCode, hmacB64, hmacHex } from "./util.js";

const SECRET = "whsec_test";
const body = '{"id":"evt_1","type":"order.paid","total":42}';

const provider = genericHmac({
  secrets: SECRET,
  signatureHeader: "x-signature",
  deliveryId: ({ headers }) => headers.get("x-delivery") ?? undefined,
  topic: ({ headers }) => headers.get("x-topic") ?? undefined,
});

const verify = (headers: Record<string, string>, payload: string | Uint8Array = body, p = provider) =>
  p.verify({ headers: new Headers(headers), body: typeof payload === "string" ? bytes(payload) : payload, now: NOW });

const good = (extra: Record<string, string> = {}) => ({ "x-signature": hmacHex(SECRET, body), "x-delivery": "d-1", ...extra });

describe("genericHmac", () => {
  it("accepts a correctly signed delivery", () => {
    const d = verify(good({ "x-topic": "order.paid" }));
    assert.equal(d.provider, "generic");
    assert.equal(d.id, "d-1");
    assert.equal(d.topic, "order.paid");
    assert.equal(d.secretIndex, 0);
  });

  it("falls back to the topic `message`", () => assert.equal(verify(good()).topic, "message"));
  it("treats an empty topic as `message`", () => assert.equal(verify(good({ "x-topic": "" })).topic, "message"));

  it("accepts an uppercase hex signature", () => {
    assert.equal(verify({ "x-signature": hmacHex(SECRET, body).toUpperCase(), "x-delivery": "d" }).id, "d");
  });

  it("supports base64 signatures", () => {
    const p = genericHmac({ secrets: SECRET, signatureHeader: "x-sig", encoding: "base64", deliveryId: () => "id" });
    assert.equal(verify({ "x-sig": hmacB64(SECRET, body) }, body, p).id, "id");
  });

  it("supports a signature prefix", () => {
    const p = genericHmac({ secrets: SECRET, signatureHeader: "x-sig", prefix: "sha256=", deliveryId: () => "id" });
    assert.equal(verify({ "x-sig": `sha256=${hmacHex(SECRET, body)}` }, body, p).id, "id");
    expectCode(() => verify({ "x-sig": hmacHex(SECRET, body) }, body, p), "signature_invalid");
    expectCode(() => verify({ "x-sig": `SHA256=${hmacHex(SECRET, body)}` }, body, p), "signature_invalid");
  });

  it("verifies binary bodies and empty bodies", () => {
    const binary = Uint8Array.from([0, 255, 1, 2, 128]);
    assert.equal(verify({ "x-signature": hmacHex(SECRET, binary), "x-delivery": "b" }, binary).id, "b");
    assert.equal(verify({ "x-signature": hmacHex(SECRET, ""), "x-delivery": "e" }, "").id, "e");
  });

  describe("rejections", () => {
    it("a missing signature header", () => expectCode(() => verify({ "x-delivery": "d" }), "signature_missing"));
    it("an empty signature header", () => expectCode(() => verify({ "x-signature": "", "x-delivery": "d" }), "signature_missing"));
    it("the wrong secret", () => {
      expectCode(() => verify({ "x-signature": hmacHex("other", body), "x-delivery": "d" }), "signature_invalid");
    });
    it("a tampered body", () => expectCode(() => verify(good(), body.replace("42", "43")), "signature_invalid"));
    it("a body with a trailing newline added", () => expectCode(() => verify(good(), `${body}\n`), "signature_invalid"));
    it("a signature of the wrong length", () => {
      expectCode(() => verify({ "x-signature": hmacHex(SECRET, body).slice(0, 62), "x-delivery": "d" }), "signature_invalid");
    });
    it("a truncated signature", () => {
      expectCode(() => verify({ "x-signature": hmacHex(SECRET, body).slice(0, 10), "x-delivery": "d" }), "signature_invalid");
    });
    it("a signature that is not hex", () => {
      expectCode(() => verify({ "x-signature": "z".repeat(64), "x-delivery": "d" }), "signature_invalid");
    });
    it("a signature with extra characters", () => {
      expectCode(() => verify({ "x-signature": `${hmacHex(SECRET, body)}00`, "x-delivery": "d" }), "signature_invalid");
    });
    it("a base64 signature when hex is expected", () => {
      expectCode(() => verify({ "x-signature": hmacB64(SECRET, body), "x-delivery": "d" }), "signature_invalid");
    });
  });

  it("checks the signature before looking at the delivery id", () => {
    expectCode(() => verify({ "x-signature": "00".repeat(32) }), "signature_invalid");
  });

  it("rejects a valid signature without a delivery id as malformed", () => {
    expectCode(() => verify({ "x-signature": hmacHex(SECRET, body) }), "malformed");
    expectCode(() => verify({ "x-signature": hmacHex(SECRET, body), "x-delivery": "" }), "malformed");
  });

  describe("why the raw body matters", () => {
    const signed = '{ "b": 2,  "a": 1.0 }';
    const reserialised = JSON.stringify(JSON.parse(signed));
    it("re-serialised JSON no longer verifies", () => {
      assert.notEqual(signed, reserialised);
      assert.equal(verify({ "x-signature": hmacHex(SECRET, signed), "x-delivery": "d" }, signed).id, "d");
      expectCode(() => verify({ "x-signature": hmacHex(SECRET, signed), "x-delivery": "d" }, reserialised), "signature_invalid");
    });
    it("a single extra space changes the signature", () => {
      expectCode(() => verify({ "x-signature": hmacHex(SECRET, signed), "x-delivery": "d" }, signed.replace("  ", " ")), "signature_invalid");
    });
  });

  describe("secret rotation", () => {
    const rotating = genericHmac({ secrets: ["new-secret", "old-secret"], signatureHeader: "x-signature", deliveryId: () => "id" });
    it("accepts the new secret and reports index 0", () => {
      assert.equal(verify({ "x-signature": hmacHex("new-secret", body) }, body, rotating).secretIndex, 0);
    });
    it("still accepts the old secret and reports index 1", () => {
      assert.equal(verify({ "x-signature": hmacHex("old-secret", body) }, body, rotating).secretIndex, 1);
    });
    it("rejects a secret that was removed", () => {
      expectCode(() => verify({ "x-signature": hmacHex("retired", body) }, body, rotating), "signature_invalid");
    });
  });

  it("uses a custom provider name", () => {
    const p = genericHmac({ secrets: SECRET, signatureHeader: "x-signature", deliveryId: () => "id", name: "acme" });
    assert.equal(verify({ "x-signature": hmacHex(SECRET, body) }, body, p).provider, "acme");
  });

  it("refuses to be built without secrets", () => {
    assert.throws(() => genericHmac({ secrets: [], signatureHeader: "x", deliveryId: () => "id" }), TypeError);
    assert.throws(() => genericHmac({ secrets: "", signatureHeader: "x", deliveryId: () => "id" }), TypeError);
  });
});
