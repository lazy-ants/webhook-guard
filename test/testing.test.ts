import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createReceiver, genericHmac, github, shopify, stripe } from "../src/index.js";
import { githubRequest, shopifyRequest, signHmac, signShopify, signStripe, stripeRequest } from "../src/testing.js";
import { hmacB64, hmacHex } from "./util.js";

describe("testing helpers", () => {
  it("signShopify matches an independent HMAC", () => assert.equal(signShopify("k", "body"), hmacB64("k", "body")));
  it("signHmac defaults to hex and supports base64 and a prefix", () => {
    assert.equal(signHmac("k", "body"), hmacHex("k", "body"));
    assert.equal(signHmac("k", "body", { encoding: "base64" }), hmacB64("k", "body"));
    assert.equal(signHmac("k", "body", { prefix: "sha256=" }), `sha256=${hmacHex("k", "body")}`);
  });
  it("signStripe puts the timestamp into the signed payload", () => {
    const header = signStripe("k", "body", 100);
    assert.match(header, /^t=100,v1=[0-9a-f]{64}$/);
    assert.notEqual(header, signStripe("k", "body", 101));
  });
  it("signStripe defaults to the current time", () => {
    const t = Number(/^t=(\d+)/.exec(signStripe("k", "b"))?.[1]);
    assert.ok(Math.abs(t - Date.now() / 1000) < 5);
  });

  it("githubRequest is accepted by the github provider and carries the delivery id", async () => {
    const seen: string[] = [];
    const receiver = createReceiver({ provider: github({ secrets: "k" }), handlers: { push: (e) => void seen.push(`${e.id}:${e.topic}`) } });
    const res = await receiver.handle(githubRequest({ secret: "k", event: "push", body: { ref: "refs/heads/main" }, deliveryId: "d-1" }));
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ["d-1:push"]);
  });
  it("githubRequest signed with another secret is refused", async () => {
    const receiver = createReceiver({ provider: github({ secrets: "k" }), handlers: { push: () => undefined } });
    const res = await receiver.handle(githubRequest({ secret: "other", event: "push", body: "{}" }));
    assert.equal(res.status, 401);
  });

  it("shopifyRequest is accepted by the shopify provider", async () => {
    const seen: string[] = [];
    const receiver = createReceiver({ provider: shopify({ secrets: "k" }), handlers: { "orders/create": (e) => void seen.push(e.meta["shopDomain"] ?? "") } });
    const res = await receiver.handle(shopifyRequest({ secret: "k", topic: "orders/create", body: { id: 1 }, shopDomain: "a.myshopify.com" }));
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ["a.myshopify.com"]);
  });

  it("shopifyRequest signed with another secret is rejected", async () => {
    const receiver = createReceiver({ provider: shopify({ secrets: "k" }), handlers: {} });
    assert.equal((await receiver.handle(shopifyRequest({ secret: "other", topic: "t", body: {} }))).status, 401);
  });

  it("shopifyRequest sends string and binary bodies untouched", async () => {
    const seen: number[][] = [];
    const receiver = createReceiver({ provider: shopify({ secrets: "k" }), handlers: { t: (e) => void seen.push([...e.rawBody]) } });
    await receiver.handle(shopifyRequest({ secret: "k", topic: "t", body: Uint8Array.from([0, 255, 7]) }));
    await receiver.handle(shopifyRequest({ secret: "k", topic: "t", body: "  spaced  " }));
    assert.deepEqual(seen, [[0, 255, 7], [...new TextEncoder().encode("  spaced  ")]]);
  });

  it("shopifyRequest gives each request its own delivery id by default", () => {
    const a = shopifyRequest({ secret: "k", topic: "t", body: {} });
    const b = shopifyRequest({ secret: "k", topic: "t", body: {} });
    assert.notEqual(a.headers.get("x-shopify-webhook-id"), b.headers.get("x-shopify-webhook-id"));
  });

  it("shopifyRequest lets a header be overridden", () => {
    const r = shopifyRequest({ secret: "k", topic: "t", body: {}, headers: { "x-shopify-topic": "other" } });
    assert.equal(r.headers.get("x-shopify-topic"), "other");
  });

  it("stripeRequest is accepted by the stripe provider", async () => {
    const seen: unknown[] = [];
    const receiver = createReceiver({
      provider: stripe({ secrets: "whsec" }),
      handlers: { "invoice.paid": (e) => void seen.push(e.json()) },
    });
    const res = await receiver.handle(stripeRequest({ secret: "whsec", type: "invoice.paid", id: "evt_9", data: { amount: 500 } }));
    assert.equal(res.status, 200);
    assert.deepEqual(seen, [{ id: "evt_9", type: "invoice.paid", amount: 500 }]);
  });

  it("stripeRequest signed for an old time is rejected by the tolerance", async () => {
    const receiver = createReceiver({ provider: stripe({ secrets: "whsec" }), handlers: {} });
    const old = Math.floor(Date.now() / 1000) - 3600;
    const res = await receiver.handle(stripeRequest({ secret: "whsec", type: "x.y", timestampSeconds: old }));
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { error: string }).error, "timestamp_outside_tolerance");
  });

  it("a request built with signHmac passes the generic provider", async () => {
    const provider = genericHmac({ secrets: "k", signatureHeader: "x-sig", prefix: "sha256=", deliveryId: () => "id" });
    const receiver = createReceiver({ provider, handlers: { "*": () => undefined } });
    const body = "payload";
    const res = await receiver.handle(new Request("https://x.test/", { method: "POST", body, headers: { "x-sig": signHmac("k", body, { prefix: "sha256=" }) } }));
    assert.equal(res.status, 200);
  });
});
