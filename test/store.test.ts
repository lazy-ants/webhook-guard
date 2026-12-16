import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStore } from "../src/store.js";

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe("MemoryStore", () => {
  it("does not know a key it has not seen", () => assert.equal(new MemoryStore().has("a"), false));

  it("remembers an added key", () => {
    const s = new MemoryStore();
    s.add("a", 1000);
    assert.equal(s.has("a"), true);
  });

  it("keeps keys independent", () => {
    const s = new MemoryStore();
    s.add("a", 1000);
    assert.equal(s.has("b"), false);
    assert.equal(s.has("A"), false);
  });

  it("works with await like an async store", async () => {
    const s = new MemoryStore();
    await s.add("a", 1000);
    assert.equal(await s.has("a"), true);
  });

  describe("expiry", () => {
    it("forgets a key after its ttl", () => {
      const c = clock();
      const s = new MemoryStore({ now: c.now });
      s.add("a", 100);
      c.advance(99);
      assert.equal(s.has("a"), true);
      c.advance(1);
      assert.equal(s.has("a"), false);
    });

    it("expires each key on its own schedule", () => {
      const c = clock();
      const s = new MemoryStore({ now: c.now });
      s.add("short", 10);
      s.add("long", 1000);
      c.advance(500);
      assert.equal(s.has("short"), false);
      assert.equal(s.has("long"), true);
    });

    it("refreshes the ttl when a key is added again", () => {
      const c = clock();
      const s = new MemoryStore({ now: c.now });
      s.add("a", 100);
      c.advance(90);
      s.add("a", 100);
      c.advance(90);
      assert.equal(s.has("a"), true);
      c.advance(10);
      assert.equal(s.has("a"), false);
    });

    it("drops an expired key from memory when it is looked up", () => {
      const c = clock();
      const s = new MemoryStore({ now: c.now });
      s.add("a", 1);
      c.advance(5);
      assert.equal(s.size, 1);
      s.has("a");
      assert.equal(s.size, 0);
    });

    it("lets an expired key be added again", () => {
      const c = clock();
      const s = new MemoryStore({ now: c.now });
      s.add("a", 1);
      c.advance(5);
      s.add("a", 10);
      assert.equal(s.has("a"), true);
    });
  });

  describe("validation", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      it(`rejects the ttl ${bad}`, () => assert.throws(() => new MemoryStore().add("a", bad), TypeError));
    }
    it("accepts a very small positive ttl", () => assert.doesNotThrow(() => new MemoryStore().add("a", 0.5)));
  });
});
