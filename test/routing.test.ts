import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createReceiver, resolveHandler, shopify } from "../src/index.js";
import type { WebhookHandler } from "../src/index.js";
import { shopifyRequest } from "./util.js";

const provider = shopify({ secrets: "s3cret" });
const named = (label: string, log: string[]): WebhookHandler => () => void log.push(label);

describe("resolveHandler", () => {
  const log: string[] = [];
  const h = {
    exact: named("exact", log),
    orders: named("orders/*", log),
    ordersPaid: named("orders/paid/*", log),
    any: named("*", log),
  };
  const handlers = {
    "orders/create": h.exact,
    "orders/*": h.orders,
    "orders/paid/*": h.ordersPaid,
    "*": h.any,
  };

  it("prefers an exact match", () => assert.equal(resolveHandler(handlers, "orders/create"), h.exact));
  it("falls back to a prefix", () => assert.equal(resolveHandler(handlers, "orders/cancelled"), h.orders));
  it("prefers the longest prefix", () => assert.equal(resolveHandler(handlers, "orders/paid/refund"), h.ordersPaid));
  it("falls back to the catch-all", () => assert.equal(resolveHandler(handlers, "products/update"), h.any));
  it("returns undefined without a catch-all", () => {
    assert.equal(resolveHandler({ "orders/*": h.orders }, "products/update"), undefined);
  });
  it("matches a prefix against the whole topic, not a substring", () => {
    assert.equal(resolveHandler({ "orders/*": h.orders }, "x/orders/create"), undefined);
  });
  it("matches a prefix only at a character boundary the pattern chose", () => {
    assert.equal(resolveHandler({ "order*": h.orders }, "orders/create"), h.orders);
  });
  it("does not match the prefix itself when the pattern has a trailing slash", () => {
    assert.equal(resolveHandler({ "orders/*": h.orders }, "orders"), undefined);
  });
  it("does not use a literal `*` topic as a handler key by accident", () => {
    assert.equal(resolveHandler({ "orders/*": h.orders }, "orders/*"), h.orders);
  });
  it("ignores inherited object properties", () => {
    for (const topic of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      assert.equal(resolveHandler({}, topic), undefined, topic);
    }
  });
  it("returns undefined for an empty handler map", () => assert.equal(resolveHandler({}, "a"), undefined));
});

describe("receiver: routing and unhandled topics", () => {
  it("routes by prefix and catch-all end to end", async () => {
    const log: string[] = [];
    const receiver = createReceiver({
      provider,
      handlers: { "orders/*": named("orders", log), "*": named("other", log) },
    });
    await receiver.handle(shopifyRequest({ topic: "orders/paid", id: "1" }));
    await receiver.handle(shopifyRequest({ topic: "products/create", id: "2" }));
    assert.deepEqual(log, ["orders", "other"]);
  });

  it("acknowledges an unhandled topic by default", async () => {
    const receiver = createReceiver({ provider, handlers: {} });
    const res = await receiver.handle(shopifyRequest({ topic: "x/y" }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ignored" });
  });

  it("rejects an unhandled topic with 422 when asked to", async () => {
    const receiver = createReceiver({ provider, handlers: {}, unhandledTopics: "reject" });
    const res = await receiver.handle(shopifyRequest({ topic: "x/y" }));
    assert.equal(res.status, 422);
    assert.equal(((await res.json()) as { error: string }).error, "unhandled_topic");
  });

  it("still verifies the signature before answering 422", async () => {
    const receiver = createReceiver({ provider, handlers: {}, unhandledTopics: "reject" });
    assert.equal((await receiver.handle(shopifyRequest({ topic: "x/y", secret: "wrong" }))).status, 401);
  });

  it("does not reject a topic that a catch-all handles", async () => {
    const log: string[] = [];
    const receiver = createReceiver({ provider, handlers: { "*": named("all", log) }, unhandledTopics: "reject" });
    assert.equal((await receiver.handle(shopifyRequest({ topic: "anything" }))).status, 200);
    assert.deepEqual(log, ["all"]);
  });

  it("refuses an unknown unhandledTopics value", () => {
    assert.throws(() => createReceiver({ provider, handlers: {}, unhandledTopics: "drop" as never }), TypeError);
  });
});
