import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { MemoryStore, createReceiver, shopify, stripe } from "../src/index.js";
import type { TraceEvent } from "../src/index.js";
import { FileStore } from "../src/node.js";
import { shopifyRequest, stripeRequest } from "../src/testing.js";

// Scenarios that mirror how a store backend actually meets webhooks.

let dir: string;
before(async () => void (dir = await mkdtemp(join(tmpdir(), "wg-e2e-"))));
after(() => rm(dir, { recursive: true, force: true }));

describe("end to end: an order webhook", () => {
  it("survives a failing database, the sender's retry and a late duplicate", async () => {
    const orders = new Map<string, number>();
    let databaseUp = false;
    const trace: TraceEvent[] = [];
    const receiver = createReceiver({
      provider: shopify({ secrets: "app-secret" }),
      store: new MemoryStore(),
      onEvent: (e) => void trace.push(e),
      handlers: {
        "orders/create": (event) => {
          if (!databaseUp) throw new Error("connection refused");
          const order = event.json<{ id: number }>();
          orders.set(String(order.id), (orders.get(String(order.id)) ?? 0) + 1);
        },
      },
    });
    const delivery = () => shopifyRequest({ secret: "app-secret", topic: "orders/create", body: { id: 1001 }, webhookId: "wh-1001" });

    assert.equal((await receiver.handle(delivery())).status, 500); // sender will retry
    databaseUp = true;
    assert.equal((await receiver.handle(delivery())).status, 200); // retry succeeds
    assert.equal((await receiver.handle(delivery())).status, 200); // late duplicate
    assert.equal(orders.get("1001"), 1);
    assert.deepEqual(trace.map((e) => e.outcome), ["handler_failed", "processed", "duplicate"]);
  });

  it("creates each order once when the sender delivers the same webhook twice at the same time", async () => {
    let created = 0;
    const receiver = createReceiver({
      provider: shopify({ secrets: "k" }),
      store: new MemoryStore(),
      handlers: {
        "orders/create": async () => {
          await new Promise((r) => setTimeout(r, 10));
          created += 1;
        },
      },
    });
    const make = () => shopifyRequest({ secret: "k", topic: "orders/create", body: { id: 7 }, webhookId: "same" });
    const [a, b] = await Promise.all([receiver.handle(make()), receiver.handle(make())]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(created, 1);
    // The sender retries the 409 and now sees an acknowledged duplicate.
    const retry = await receiver.handle(make());
    assert.deepEqual(await retry.json(), { status: "duplicate" });
    assert.equal(created, 1);
  });

  it("does not run a handler again after a restart when the store is file-backed", async () => {
    const path = join(dir, "restart.jsonl");
    let runs = 0;
    const build = async () =>
      createReceiver({
        provider: shopify({ secrets: "k" }),
        store: await FileStore.open(path),
        handlers: { "orders/create": () => void (runs += 1) },
      });
    const make = () => shopifyRequest({ secret: "k", topic: "orders/create", body: { id: 1 }, webhookId: "persisted" });

    const before = await build();
    assert.equal(((await (await before.handle(make())).json()) as { status: string }).status, "processed");
    const afterRestart = await build();
    assert.equal(((await (await afterRestart.handle(make())).json()) as { status: string }).status, "duplicate");
    assert.equal(runs, 1);
  });
});

describe("end to end: payment events", () => {
  const T = Math.floor(Date.now() / 1000);

  it("accepts a fresh signed event and refuses a replayed capture of an old one", async () => {
    let paid = 0;
    const receiver = createReceiver({
      provider: stripe({ secrets: "whsec" }),
      handlers: { "payment_intent.succeeded": () => void (paid += 1) },
    });
    assert.equal((await receiver.handle(stripeRequest({ secret: "whsec", type: "payment_intent.succeeded", timestampSeconds: T }))).status, 200);
    const replay = await receiver.handle(stripeRequest({ secret: "whsec", type: "payment_intent.succeeded", timestampSeconds: T - 3600 }));
    assert.equal(replay.status, 401);
    assert.equal(paid, 1);
  });

  it("refuses a replay of a fresh capture only through the idempotency store", async () => {
    let paid = 0;
    const receiver = createReceiver({
      provider: stripe({ secrets: "whsec" }),
      store: new MemoryStore(),
      handlers: { "payment_intent.succeeded": () => void (paid += 1) },
    });
    const captured = () => stripeRequest({ secret: "whsec", type: "payment_intent.succeeded", id: "evt_fixed", timestampSeconds: T });
    await receiver.handle(captured());
    await receiver.handle(captured());
    assert.equal(paid, 1);
  });

  it("routes several event types with a prefix handler and a catch-all", async () => {
    const seen: string[] = [];
    const receiver = createReceiver({
      provider: stripe({ secrets: "whsec" }),
      handlers: {
        "invoice.*": (e) => void seen.push(`invoice:${e.topic}`),
        "*": (e) => void seen.push(`other:${e.topic}`),
      },
    });
    for (const type of ["invoice.paid", "invoice.payment_failed", "customer.created"]) {
      await receiver.handle(stripeRequest({ secret: "whsec", type }));
    }
    assert.deepEqual(seen, ["invoice:invoice.paid", "invoice:invoice.payment_failed", "other:customer.created"]);
  });
});

describe("end to end: hostile input", () => {
  const receiver = createReceiver({
    provider: shopify({ secrets: "k" }),
    store: new MemoryStore(),
    maxBodyBytes: 256,
    handlers: { "*": () => undefined },
  });

  it("never lets unsigned, mis-signed or oversized requests reach a handler", async () => {
    let reached = 0;
    const guarded = createReceiver({
      provider: shopify({ secrets: "k" }),
      maxBodyBytes: 256,
      handlers: { "*": () => void (reached += 1) },
    });
    const unsigned = shopifyRequest({ secret: "k", topic: "t", body: "{}" });
    unsigned.headers.delete("x-shopify-hmac-sha256");
    const statuses = [
      (await guarded.handle(unsigned)).status,
      (await guarded.handle(shopifyRequest({ secret: "wrong", topic: "t", body: "{}" }))).status,
      (await guarded.handle(shopifyRequest({ secret: "k", topic: "t", body: "x".repeat(257) }))).status,
      (await guarded.handle(new Request("https://x.test/", { method: "PUT", body: "{}" }))).status,
    ];
    assert.deepEqual(statuses, [401, 401, 413, 405]);
    assert.equal(reached, 0);
  });

  it("answers garbage bodies without throwing", async () => {
    for (const body of ["", "\u0000\u0000", "{".repeat(200), "🔥".repeat(10)]) {
      const res = await receiver.handle(shopifyRequest({ secret: "k", topic: "t", body }));
      assert.ok(res.status === 200 || res.status === 413, `unexpected ${res.status}`);
    }
  });

  it("a flood of forged deliveries does not fill the idempotency store", async () => {
    const store = new MemoryStore();
    const r = createReceiver({ provider: shopify({ secrets: "k" }), store, handlers: { "*": () => undefined } });
    for (let i = 0; i < 50; i++) await r.handle(shopifyRequest({ secret: "forged", topic: "t", body: "{}", webhookId: `f${i}` }));
    assert.equal(store.size, 0);
  });
});
