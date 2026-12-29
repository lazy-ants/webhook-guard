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

  describe("size limit", () => {
    it("never holds more than maxEntries keys", () => {
      const s = new MemoryStore({ maxEntries: 3 });
      for (let i = 0; i < 10; i++) s.add(`k${i}`, 1000);
      assert.equal(s.size, 3);
    });

    it("keeps the newest keys and drops the oldest", () => {
      const s = new MemoryStore({ maxEntries: 3 });
      for (const k of ["a", "b", "c", "d", "e"]) s.add(k, 1000);
      assert.deepEqual(["a", "b", "c", "d", "e"].map((k) => s.has(k)), [false, false, true, true, true]);
    });

    it("treats a refreshed key as new", () => {
      const s = new MemoryStore({ maxEntries: 3 });
      for (const k of ["a", "b", "c"]) s.add(k, 1000);
      s.add("a", 1000); // a is now the newest
      s.add("d", 1000); // evicts b
      assert.deepEqual(["a", "b", "c", "d"].map((k) => s.has(k)), [true, false, true, true]);
    });

    it("drops expired keys before live ones when it sweeps", () => {
      const c = clock();
      const s = new MemoryStore({ maxEntries: 3, sweepIntervalMs: 0, now: c.now });
      s.add("old-but-long", 10_000);
      s.add("short-1", 10);
      s.add("short-2", 10);
      c.advance(50);
      s.add("new", 10_000); // over the limit: the two expired keys go, the long-lived one stays
      assert.equal(s.has("old-but-long"), true);
      assert.equal(s.has("new"), true);
      assert.equal(s.size, 2);
      assert.equal(s.evictedBeforeExpiry, 0);
    });

    it("counts live keys that had to be evicted", () => {
      const s = new MemoryStore({ maxEntries: 2 });
      for (const k of ["a", "b", "c", "d"]) s.add(k, 1000);
      assert.equal(s.evictedBeforeExpiry, 2);
    });

    it("does not count expired keys as evicted early", () => {
      const c = clock();
      const s = new MemoryStore({ maxEntries: 2, sweepIntervalMs: 0, now: c.now });
      s.add("a", 5);
      s.add("b", 5);
      c.advance(10);
      s.add("c", 1000);
      assert.equal(s.evictedBeforeExpiry, 0);
    });

    it("does not rescan on every insert while the store stays full", () => {
      const c = clock();
      const s = new MemoryStore({ maxEntries: 2, sweepIntervalMs: 60_000, now: c.now });
      s.add("a", 5);
      s.add("b", 5);
      c.advance(10); // a and b are expired but no sweep is due yet
      s.add("c", 1000); // over the limit: the oldest is evicted instead of scanning
      assert.equal(s.size, 2); // a scan would have removed b as well
      assert.equal(s.evictedBeforeExpiry, 0);
    });

    it("holds the default of 10 000 keys", () => {
      const s = new MemoryStore();
      for (let i = 0; i < 10_001; i++) s.add(`k${i}`, 1000);
      assert.equal(s.size, 10_000);
      assert.equal(s.has("k0"), false);
      assert.equal(s.has("k10000"), true);
    });

    it("works with a limit of one", () => {
      const s = new MemoryStore({ maxEntries: 1 });
      s.add("a", 1000);
      s.add("b", 1000);
      assert.deepEqual([s.has("a"), s.has("b")], [false, true]);
    });

    for (const bad of [0, -1, 1.5, Number.NaN]) {
      it(`rejects maxEntries ${bad}`, () => assert.throws(() => new MemoryStore({ maxEntries: bad }), TypeError));
    }
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      it(`rejects sweepIntervalMs ${bad}`, () => assert.throws(() => new MemoryStore({ sweepIntervalMs: bad }), TypeError));
    }
  });

  describe("sweep", () => {
    it("removes expired keys and reports the count", () => {
      const c = clock();
      const s = new MemoryStore({ now: c.now });
      s.add("a", 5);
      s.add("b", 5);
      s.add("c", 1000);
      c.advance(10);
      assert.equal(s.sweep(), 2);
      assert.equal(s.size, 1);
    });
    it("returns zero when nothing has expired", () => {
      const s = new MemoryStore();
      s.add("a", 1000);
      assert.equal(s.sweep(), 0);
    });
  });
});

it("does not count an expired key as evicted before its expiry", () => {
  let now = 0;
  const store = new MemoryStore({ now: () => now, maxEntries: 2 });
  store.add("a", 10);
  store.add("b", 1_000);
  now = 20;
  store.add("c", 1_000); // drops "a", expired but not swept yet
  assert.equal(store.evictedBeforeExpiry, 0);
  store.add("d", 1_000); // drops "b", still live
  assert.equal(store.evictedBeforeExpiry, 1);
});
