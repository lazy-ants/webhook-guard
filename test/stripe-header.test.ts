import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseStripeSignature } from "../src/providers/stripe.js";
import { expectCode } from "./util.js";

const sig = "a".repeat(64);
const other = "b".repeat(64);

describe("parseStripeSignature", () => {
  it("reads the timestamp and one v1 signature", () => {
    assert.deepEqual(parseStripeSignature(`t=1492774577,v1=${sig}`), { timestamp: 1492774577, signatures: [sig] });
  });

  it("collects several v1 signatures in order", () => {
    assert.deepEqual(parseStripeSignature(`t=1,v1=${sig},v1=${other}`).signatures, [sig, other]);
  });

  it("ignores other schemes such as v0", () => {
    assert.deepEqual(parseStripeSignature(`t=1,v0=${other},v1=${sig}`).signatures, [sig]);
  });

  it("does not depend on the order of the pairs", () => {
    assert.deepEqual(parseStripeSignature(`v1=${sig},t=5`), { timestamp: 5, signatures: [sig] });
  });

  it("tolerates spaces around the pairs", () => {
    assert.deepEqual(parseStripeSignature(` t=7 , v1=${sig} `), { timestamp: 7, signatures: [sig] });
  });

  it("ignores unknown keys", () => {
    assert.equal(parseStripeSignature(`t=1,foo=bar,v1=${sig}`).signatures.length, 1);
  });

  it("keeps a value that itself contains an equals sign", () => {
    assert.deepEqual(parseStripeSignature("t=1,v1=ab=cd").signatures, ["ab=cd"]);
  });

  const malformed: Array<[string, string]> = [
    ["an empty header", ""],
    ["only whitespace", "   "],
    ["no timestamp", `v1=${sig}`],
    ["a non-numeric timestamp", `t=abc,v1=${sig}`],
    ["a fractional timestamp", `t=1.5,v1=${sig}`],
    ["a negative timestamp", `t=-5,v1=${sig}`],
    ["an empty timestamp", `t=,v1=${sig}`],
    ["a timestamp that is far too long", `t=${"9".repeat(20)},v1=${sig}`],
    ["two timestamps", `t=1,t=2,v1=${sig}`],
    ["an item without an equals sign", `t=1,garbage,v1=${sig}`],
    ["an item that starts with an equals sign", `t=1,=x,v1=${sig}`],
  ];
  for (const [name, header] of malformed) {
    it(`rejects ${name} as malformed`, () => expectCode(() => parseStripeSignature(header), "malformed"));
  }

  it("treats a header without any v1 as an invalid signature", () => {
    expectCode(() => parseStripeSignature(`t=1,v0=${sig}`), "signature_invalid");
  });
});
