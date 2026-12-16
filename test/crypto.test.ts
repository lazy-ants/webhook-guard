import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeSignature, findMatchingSecret, hmacSha256, normalizeSecrets, safeEqual } from "../src/crypto.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("hmacSha256", () => {
  it("matches the well-known fox vector", () => {
    const mac = hmacSha256("key", "The quick brown fox jumps over the lazy dog");
    assert.equal(hex(mac), "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  });

  it("matches RFC 4231 test case 1", () => {
    const key = new Uint8Array(20).fill(0x0b);
    assert.equal(hex(hmacSha256(key, "Hi There")), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7");
  });

  it("treats a string key and its bytes the same", () => {
    assert.deepEqual(hmacSha256("secret", "x"), hmacSha256(new TextEncoder().encode("secret"), "x"));
  });

  it("changes when a single byte of the data changes", () => {
    assert.notDeepEqual(hmacSha256("k", "payload"), hmacSha256("k", "payloae"));
  });
});

describe("safeEqual", () => {
  const cases: Array<[string, number[], number[], boolean]> = [
    ["identical bytes", [1, 2, 3], [1, 2, 3], true],
    ["different last byte", [1, 2, 3], [1, 2, 4], false],
    ["different first byte", [9, 2, 3], [1, 2, 3], false],
    ["shorter input", [1, 2], [1, 2, 3], false],
    ["longer input", [1, 2, 3, 4], [1, 2, 3], false],
    ["both empty", [], [], true],
    ["empty vs one byte", [], [0], false],
  ];
  for (const [name, a, b, want] of cases) {
    it(`${name}: ${want}`, () => assert.equal(safeEqual(Uint8Array.from(a), Uint8Array.from(b)), want));
  }
});

describe("decodeSignature", () => {
  const good = hmacSha256("k", "d");
  it("decodes lower and upper case hex", () => {
    assert.deepEqual(decodeSignature(hex(good), "hex"), good);
    assert.deepEqual(decodeSignature(hex(good).toUpperCase(), "hex"), good);
  });
  it("decodes canonical base64", () => {
    assert.deepEqual(decodeSignature(good.toString("base64"), "base64"), good);
  });
  const bad: Array<[string, string, "hex" | "base64"]> = [
    ["empty hex", "", "hex"],
    ["odd-length hex", "abc", "hex"],
    ["non-hex characters", "zz11", "hex"],
    ["hex with a space", "ab cd", "hex"],
    ["empty base64", "", "base64"],
    ["base64 without padding", "YWJjZA", "base64"],
    ["base64 with a url-safe character", "YW-j", "base64"],
    ["base64 with trailing newline", "YWJjZA==\n", "base64"],
    ["base64 with non-canonical trailing bits", "YWJjZB==", "base64"],
    ["base64 with padding in the middle", "YW=jZA==", "base64"],
  ];
  for (const [name, value, enc] of bad) {
    it(`rejects ${name}`, () => assert.equal(decodeSignature(value, enc), null));
  }
});

describe("normalizeSecrets", () => {
  it("wraps a single secret", () => assert.deepEqual(normalizeSecrets("a"), ["a"]));
  it("keeps a list in order", () => assert.deepEqual(normalizeSecrets(["new", "old"]), ["new", "old"]));
  it("wraps a single Uint8Array secret", () => {
    const key = new Uint8Array([1, 2]);
    assert.deepEqual(normalizeSecrets(key), [key]);
  });
  it("rejects an empty list", () => assert.throws(() => normalizeSecrets([]), TypeError));
  it("rejects an empty string", () => assert.throws(() => normalizeSecrets(""), /empty/));
  it("rejects an empty secret inside a list", () => assert.throws(() => normalizeSecrets(["ok", ""]), /empty/));
});

describe("findMatchingSecret", () => {
  const data = "body";
  const sig = (s: string) => hmacSha256(s, data);
  it("returns the index of the matching secret", () => {
    assert.equal(findMatchingSecret(["a", "b", "c"], data, [sig("b")]), 1);
  });
  it("returns the first index when several match", () => {
    assert.equal(findMatchingSecret(["a", "a"], data, [sig("a")]), 0);
  });
  it("returns -1 when nothing matches", () => {
    assert.equal(findMatchingSecret(["a", "b"], data, [sig("zzz")]), -1);
  });
  it("returns -1 without candidates", () => assert.equal(findMatchingSecret(["a"], data, []), -1));
  it("accepts any of several candidate signatures", () => {
    assert.equal(findMatchingSecret(["a"], data, [sig("x"), sig("a")]), 0);
  });
});
