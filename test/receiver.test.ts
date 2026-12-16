import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createReceiver, shopify, stripe } from "../src/index.js";
import type { WebhookEvent } from "../src/index.js";
import { hmacB64, shopifyRequest } from "./util.js";

const SECRET = "s3cret";
const provider = shopify({ secrets: SECRET });

function setup(handlers: Record<string, (e: WebhookEvent) => void | Promise<void>> = {}, extra: object = {}) {
  const seen: WebhookEvent[] = [];
  const receiver = createReceiver({
    provider,
    handlers: { "orders/create": (e) => void seen.push(e), ...handlers },
    ...extra,
  });
  return { receiver, seen };
}

describe("receiver: verify and dispatch", () => {
  it("passes a verified delivery to the handler for its topic", async () => {
    const { receiver, seen } = setup();
    const res = await receiver.handle(shopifyRequest({ body: '{"id":42}', id: "wh-42" }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "processed" });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.id, "wh-42");
    assert.equal(seen[0]?.topic, "orders/create");
    assert.equal(seen[0]?.provider, "shopify");
    assert.equal(seen[0]?.secretIndex, 0);
  });

  it("gives the handler the exact raw bytes", async () => {
    const { receiver, seen } = setup();
    const raw = '{ "b": 2,\n  "a": 1.0 }';
    await receiver.handle(shopifyRequest({ body: raw }));
    assert.equal(new TextDecoder().decode(seen[0]?.rawBody), raw);
    assert.equal(seen[0]?.text(), raw);
  });

  it("parses json on demand", async () => {
    const { receiver, seen } = setup();
    await receiver.handle(shopifyRequest({ body: '{"order":{"id":7,"total":"9.50"}}' }));
    assert.deepEqual(seen[0]?.json(), { order: { id: 7, total: "9.50" } });
  });

  it("throws a SyntaxError from json() on a body that is not JSON, without failing the delivery", async () => {
    let thrown: unknown;
    const { receiver } = setup({
      "orders/create": (e) => {
        try {
          e.json();
        } catch (error) {
          thrown = error;
        }
      },
    });
    const res = await receiver.handle(shopifyRequest({ body: "plain text" }));
    assert.equal(res.status, 200);
    assert.ok(thrown instanceof SyntaxError);
  });

  it("decodes text() leniently for invalid UTF-8", async () => {
    const { receiver, seen } = setup();
    await receiver.handle(shopifyRequest({ body: Uint8Array.from([0x61, 0xff, 0x62]) }));
    assert.equal(seen[0]?.text(), "a�b");
    assert.deepEqual(seen[0]?.rawBody, Uint8Array.from([0x61, 0xff, 0x62]));
  });

  it("exposes headers, meta and the receive time", async () => {
    const receivedAt = new Date("2026-02-03T04:05:06.000Z");
    const { receiver, seen } = setup({}, { now: () => receivedAt });
    await receiver.handle(shopifyRequest({ headers: { "x-shopify-shop-domain": "acme.myshopify.com" } }));
    assert.equal(seen[0]?.headers.get("x-shopify-shop-domain"), "acme.myshopify.com");
    assert.deepEqual(seen[0]?.meta, { shopDomain: "acme.myshopify.com" });
    assert.equal(seen[0]?.receivedAt.getTime(), receivedAt.getTime());
  });

  it("routes each topic to its own handler", async () => {
    const calls: string[] = [];
    const { receiver } = setup({
      "orders/create": () => void calls.push("create"),
      "products/update": () => void calls.push("update"),
    });
    await receiver.handle(shopifyRequest({ topic: "products/update", id: "a" }));
    await receiver.handle(shopifyRequest({ topic: "orders/create", id: "b" }));
    assert.deepEqual(calls, ["update", "create"]);
  });

  it("acknowledges a topic without a handler and does not call the others", async () => {
    const { receiver, seen } = setup();
    const res = await receiver.handle(shopifyRequest({ topic: "customers/delete" }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ignored" });
    assert.equal(seen.length, 0);
  });

  it("does not treat inherited object properties as handlers", async () => {
    const { receiver } = setup();
    for (const topic of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const res = await receiver.handle(shopifyRequest({ topic, id: topic }));
      assert.equal(res.status, 200, topic);
      assert.deepEqual(await res.json(), { status: "ignored" }, topic);
    }
  });

  it("supports synchronous and asynchronous handlers", async () => {
    const order: string[] = [];
    const { receiver } = setup({
      "orders/create": async () => {
        await new Promise((r) => setTimeout(r, 5));
        order.push("async done");
      },
    });
    await receiver.handle(shopifyRequest());
    order.push("after");
    assert.deepEqual(order, ["async done", "after"]);
  });

  it("works with a Stripe provider and an injected clock", async () => {
    const T = 1_700_000_000;
    const payload = '{"id":"evt_1","type":"invoice.paid"}';
    const { createHmac } = await import("node:crypto");
    const sig = createHmac("sha256", "whsec").update(`${T}.${payload}`).digest("hex");
    const seen: string[] = [];
    const receiver = createReceiver({
      provider: stripe({ secrets: "whsec" }),
      handlers: { "invoice.paid": (e) => void seen.push(e.id) },
      now: () => new Date(T * 1000),
    });
    const res = await receiver.handle(
      new Request("https://x.test/h", { method: "POST", body: payload, headers: { "stripe-signature": `t=${T},v1=${sig}` } }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ["evt_1"]);
  });
});

describe("receiver: rejections", () => {
  for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
    it(`answers ${method} with 405 and an Allow header`, async () => {
      const { receiver, seen } = setup();
      const res = await receiver.handle(shopifyRequest({ method }));
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("allow"), "POST");
      assert.equal(seen.length, 0);
    });
  }

  it("answers a wrong signature with 401 and does not call the handler", async () => {
    const { receiver, seen } = setup();
    const res = await receiver.handle(shopifyRequest({ secret: "wrong" }));
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { error: string }).error, "signature_invalid");
    assert.equal(seen.length, 0);
  });

  it("answers a missing signature with 401", async () => {
    const { receiver, seen } = setup();
    const request = shopifyRequest();
    request.headers.delete("x-shopify-hmac-sha256");
    assert.equal((await receiver.handle(request)).status, 401);
    assert.equal(seen.length, 0);
  });

  it("answers a tampered body with 401", async () => {
    const { receiver, seen } = setup();
    const res = await receiver.handle(shopifyRequest({ body: '{"id":2}', signature: hmacB64(SECRET, '{"id":1}') }));
    assert.equal(res.status, 401);
    assert.equal(seen.length, 0);
  });

  it("answers a validly signed delivery without a topic with 400", async () => {
    const { receiver, seen } = setup();
    const res = await receiver.handle(shopifyRequest({ topic: "" }));
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, "malformed");
    assert.equal(seen.length, 0);
  });

  it("answers an oversized body with 413 before checking the signature", async () => {
    const { receiver, seen } = setup({}, { maxBodyBytes: 20 });
    const res = await receiver.handle(shopifyRequest({ body: "x".repeat(21), secret: "wrong" }));
    assert.equal(res.status, 413);
    assert.equal(seen.length, 0);
  });

  it("accepts a body of exactly the limit", async () => {
    const { receiver, seen } = setup({}, { maxBodyBytes: 20 });
    const res = await receiver.handle(shopifyRequest({ body: "x".repeat(20) }));
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
  });

  it("answers a failing handler with 500 and hides the reason", async () => {
    const { receiver } = setup({
      "orders/create": () => {
        throw new Error("database password is hunter2");
      },
    });
    const res = await receiver.handle(shopifyRequest());
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.ok(!text.includes("hunter2"));
    assert.deepEqual(JSON.parse(text), { error: "handler_failed", message: "internal error" });
  });

  it("answers a rejected handler promise with 500", async () => {
    const { receiver } = setup({ "orders/create": () => Promise.reject(new Error("nope")) });
    assert.equal((await receiver.handle(shopifyRequest())).status, 500);
  });

  it("answers an unexpected provider failure with 500 internal_error", async () => {
    const broken = {
      name: "broken",
      verify: () => {
        throw new TypeError("bug in a custom provider");
      },
    };
    const res = await createReceiver({ provider: broken, handlers: {} }).handle(shopifyRequest());
    assert.equal(res.status, 500);
    assert.equal(((await res.json()) as { error: string }).error, "internal_error");
  });

  for (const bad of [0, -5, 1.5, Number.NaN]) {
    it(`refuses maxBodyBytes ${bad}`, () => {
      assert.throws(() => createReceiver({ provider, handlers: {}, maxBodyBytes: bad }), TypeError);
    });
  }
});
