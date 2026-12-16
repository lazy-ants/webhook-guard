import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStore, createReceiver, shopify } from "../src/index.js";
import { shopifyRequest } from "./util.js";

const provider = shopify({ secrets: "s3cret" });

function gate() {
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  return { open, release };
}

function setup(handler: () => Promise<void> | void) {
  const store = new MemoryStore();
  const receiver = createReceiver({ provider, store, handlers: { "orders/create": handler } });
  return { receiver, store };
}

const tick = () => new Promise((r) => setImmediate(r));

describe("receiver: parallel deliveries", () => {
  it("answers a copy that arrives while the first is running with 409 and Retry-After", async () => {
    const g = gate();
    let calls = 0;
    const { receiver } = setup(async () => {
      calls += 1;
      await g.open;
    });
    const first = receiver.handle(shopifyRequest({ id: "p1" }));
    await tick();
    const second = await receiver.handle(shopifyRequest({ id: "p1" }));
    assert.equal(second.status, 409);
    assert.equal(second.headers.get("retry-after"), "1");
    assert.equal(((await second.json()) as { error: string }).error, "duplicate_in_flight");
    g.release();
    assert.equal((await first).status, 200);
    assert.equal(calls, 1);
  });

  it("claims the delivery synchronously, so two simultaneous requests cannot both run", async () => {
    let calls = 0;
    const { receiver } = setup(async () => {
      calls += 1;
      await tick();
    });
    const results = await Promise.all(Array.from({ length: 10 }, () => receiver.handle(shopifyRequest({ id: "burst" }))));
    const statuses = results.map((r) => r.status).sort();
    assert.equal(calls, 1);
    assert.equal(statuses.filter((s) => s === 200).length, 1);
    assert.equal(statuses.filter((s) => s === 409).length, 9);
  });

  it("does not block different deliveries", async () => {
    const g = gate();
    let calls = 0;
    const { receiver } = setup(async () => {
      calls += 1;
      await g.open;
    });
    const a = receiver.handle(shopifyRequest({ id: "a" }));
    const b = receiver.handle(shopifyRequest({ id: "b" }));
    await tick();
    assert.equal(calls, 2);
    g.release();
    assert.deepEqual((await Promise.all([a, b])).map((r) => r.status), [200, 200]);
  });

  it("answers a copy that arrives after completion as a duplicate, not a conflict", async () => {
    const { receiver } = setup(() => undefined);
    await receiver.handle(shopifyRequest({ id: "done" }));
    const res = await receiver.handle(shopifyRequest({ id: "done" }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "duplicate" });
  });

  it("releases the claim when the handler fails, so the retry is accepted", async () => {
    let fail = true;
    let calls = 0;
    const { receiver } = setup(() => {
      calls += 1;
      if (fail) throw new Error("boom");
    });
    assert.equal((await receiver.handle(shopifyRequest({ id: "r" }))).status, 500);
    fail = false;
    assert.equal((await receiver.handle(shopifyRequest({ id: "r" }))).status, 200);
    assert.equal(calls, 2);
  });

  it("releases the claim when recording fails", async () => {
    let failAdd = true;
    const store = {
      has: () => false,
      add: () => {
        if (failAdd) throw new Error("disk");
      },
    };
    const receiver = createReceiver({ provider, store, handlers: { "orders/create": () => undefined } });
    assert.equal((await receiver.handle(shopifyRequest({ id: "s" }))).status, 500);
    failAdd = false;
    assert.equal((await receiver.handle(shopifyRequest({ id: "s" }))).status, 200);
  });

  it("releases the claim when reading the store fails", async () => {
    let failHas = true;
    const store = {
      has: () => {
        if (failHas) throw new Error("down");
        return false;
      },
      add: () => undefined,
    };
    const receiver = createReceiver({ provider, store, handlers: { "orders/create": () => undefined } });
    assert.equal((await receiver.handle(shopifyRequest({ id: "h" }))).status, 500);
    failHas = false;
    assert.equal((await receiver.handle(shopifyRequest({ id: "h" }))).status, 200);
  });

  it("releases the claim after a duplicate answer", async () => {
    const store = new MemoryStore();
    await store.add("shopify:d", 60_000);
    const receiver = createReceiver({ provider, store, handlers: { "orders/create": () => undefined } });
    await receiver.handle(shopifyRequest({ id: "d" }));
    await receiver.handle(shopifyRequest({ id: "d" }));
    assert.equal((await receiver.handle(shopifyRequest({ id: "d" }))).status, 200);
  });

  it("does not let a forged request claim a real delivery id", async () => {
    const g = gate();
    let calls = 0;
    const { receiver } = setup(async () => {
      calls += 1;
      await g.open;
    });
    const real = receiver.handle(shopifyRequest({ id: "real" }));
    await tick();
    const forged = await receiver.handle(shopifyRequest({ id: "real", secret: "wrong" }));
    assert.equal(forged.status, 401);
    g.release();
    assert.equal((await real).status, 200);
    assert.equal(calls, 1);
  });

  it("without a store still blocks parallel copies", async () => {
    const g = gate();
    const receiver = createReceiver({ provider, handlers: { "orders/create": () => g.open } });
    const first = receiver.handle(shopifyRequest({ id: "ns" }));
    await tick();
    assert.equal((await receiver.handle(shopifyRequest({ id: "ns" }))).status, 409);
    g.release();
    await first;
  });
});
