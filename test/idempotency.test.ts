import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStore, createReceiver, shopify } from "../src/index.js";
import type { IdempotencyStore } from "../src/index.js";
import { shopifyRequest } from "./util.js";

const provider = shopify({ secrets: "s3cret" });

function setup(opts: { store?: IdempotencyStore; fail?: () => boolean; ttl?: number } = {}) {
  const store = opts.store ?? new MemoryStore();
  let calls = 0;
  const receiver = createReceiver({
    provider,
    store,
    ...(opts.ttl === undefined ? {} : { idempotencyTtlMs: opts.ttl }),
    handlers: {
      "orders/create": () => {
        calls += 1;
        if (opts.fail?.()) throw new Error("boom");
      },
    },
  });
  return { receiver, store, calls: () => calls };
}

const status = async (res: Response) => ((await res.json()) as { status: string }).status;

describe("receiver: idempotency", () => {
  it("runs the handler once for a repeated delivery", async () => {
    const { receiver, calls } = setup();
    const first = await receiver.handle(shopifyRequest({ id: "wh-1" }));
    const second = await receiver.handle(shopifyRequest({ id: "wh-1" }));
    assert.equal(await status(first), "processed");
    assert.equal(second.status, 200);
    assert.equal(await status(second), "duplicate");
    assert.equal(calls(), 1);
  });

  it("handles different delivery ids separately", async () => {
    const { receiver, calls } = setup();
    await receiver.handle(shopifyRequest({ id: "a" }));
    await receiver.handle(shopifyRequest({ id: "b" }));
    assert.equal(calls(), 2);
  });

  it("treats a retry with a different body but the same id as a duplicate", async () => {
    const { receiver, calls } = setup();
    await receiver.handle(shopifyRequest({ id: "same", body: '{"v":1}' }));
    const res = await receiver.handle(shopifyRequest({ id: "same", body: '{"v":2}' }));
    assert.equal(await status(res), "duplicate");
    assert.equal(calls(), 1);
  });

  it("does not run a handler again after a successful delivery was recorded under its provider key", async () => {
    const { receiver, store } = setup();
    await receiver.handle(shopifyRequest({ id: "k1" }));
    assert.equal(await store.has("shopify:k1"), true);
    assert.equal(await store.has("k1"), false);
  });

  it("keeps ids from different providers apart", async () => {
    const store = new MemoryStore();
    await store.add("stripe:wh-1", 60_000);
    const { receiver, calls } = setup({ store });
    const res = await receiver.handle(shopifyRequest({ id: "wh-1" }));
    assert.equal(await status(res), "processed");
    assert.equal(calls(), 1);
  });

  it("runs the handler again when a delivery has not been recorded because the handler failed", async () => {
    let fail = true;
    const { receiver, calls } = setup({ fail: () => fail });
    assert.equal((await receiver.handle(shopifyRequest({ id: "retry" }))).status, 500);
    fail = false;
    const res = await receiver.handle(shopifyRequest({ id: "retry" }));
    assert.equal(await status(res), "processed");
    assert.equal(calls(), 2);
    assert.equal(await status(await receiver.handle(shopifyRequest({ id: "retry" }))), "duplicate");
    assert.equal(calls(), 2);
  });

  it("does not record a delivery whose signature is wrong", async () => {
    const { receiver, store } = setup();
    assert.equal((await receiver.handle(shopifyRequest({ id: "forged", secret: "wrong" }))).status, 401);
    assert.equal(await store.has("shopify:forged"), false);
    assert.equal(await status(await receiver.handle(shopifyRequest({ id: "forged" }))), "processed");
  });

  it("does not let an unsigned request poison a real delivery id", async () => {
    const { receiver, calls } = setup();
    await receiver.handle(shopifyRequest({ id: "victim", signature: "AAAA" }));
    assert.equal(await status(await receiver.handle(shopifyRequest({ id: "victim" }))), "processed");
    assert.equal(calls(), 1);
  });

  it("does not record deliveries for topics without a handler", async () => {
    const { receiver, store } = setup();
    assert.equal(await status(await receiver.handle(shopifyRequest({ topic: "carts/update", id: "x" }))), "ignored");
    assert.equal(await store.has("shopify:x"), false);
  });

  it("without a store every delivery is handled", async () => {
    let calls = 0;
    const receiver = createReceiver({ provider, handlers: { "orders/create": () => void (calls += 1) } });
    await receiver.handle(shopifyRequest({ id: "same" }));
    await receiver.handle(shopifyRequest({ id: "same" }));
    assert.equal(calls, 2);
  });

  it("remembers a delivery for the configured ttl", async () => {
    let now = 1_000;
    const store = new MemoryStore({ now: () => now });
    const { receiver, calls } = setup({ store, ttl: 500 });
    await receiver.handle(shopifyRequest({ id: "t" }));
    now += 499;
    assert.equal(await status(await receiver.handle(shopifyRequest({ id: "t" }))), "duplicate");
    now += 1;
    assert.equal(await status(await receiver.handle(shopifyRequest({ id: "t" }))), "processed");
    assert.equal(calls(), 2);
  });

  it("works with a store that returns promises", async () => {
    const seenKeys = new Set<string>();
    const asyncStore: IdempotencyStore = {
      has: async (k) => seenKeys.has(k),
      add: async (k) => void seenKeys.add(k),
    };
    const { receiver, calls } = setup({ store: asyncStore });
    await receiver.handle(shopifyRequest({ id: "p" }));
    assert.equal(await status(await receiver.handle(shopifyRequest({ id: "p" }))), "duplicate");
    assert.equal(calls(), 1);
  });

  describe("store failures", () => {
    it("answers 500 when reading the store fails, without running the handler", async () => {
      const broken: IdempotencyStore = {
        has: () => Promise.reject(new Error("redis down")),
        add: () => undefined,
      };
      const { receiver, calls } = setup({ store: broken });
      const res = await receiver.handle(shopifyRequest());
      assert.equal(res.status, 500);
      assert.equal(((await res.json()) as { error: string }).error, "store_failed");
      assert.equal(calls(), 0);
    });

    it("answers 500 when recording fails, so the sender retries", async () => {
      const broken: IdempotencyStore = {
        has: () => false,
        add: () => Promise.reject(new Error("disk full")),
      };
      const { receiver, calls } = setup({ store: broken });
      const res = await receiver.handle(shopifyRequest());
      assert.equal(res.status, 500);
      assert.equal(((await res.json()) as { error: string }).error, "store_failed");
      assert.equal(calls(), 1); // at-least-once: the handler ran, the retry will run it again
    });

    it("does not leak the store's error message", async () => {
      const broken: IdempotencyStore = { has: () => { throw new Error("password=hunter2"); }, add: () => undefined };
      const { receiver } = setup({ store: broken });
      assert.ok(!(await (await receiver.handle(shopifyRequest())).text()).includes("hunter2"));
    });
  });

  for (const bad of [0, -1, Number.NaN]) {
    it(`refuses idempotencyTtlMs ${bad}`, () => {
      assert.throws(() => createReceiver({ provider, handlers: {}, idempotencyTtlMs: bad }), TypeError);
    });
  }
});
