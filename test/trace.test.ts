import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStore, createReceiver, shopify } from "../src/index.js";
import type { TraceEvent, WebhookError } from "../src/index.js";
import { shopifyRequest } from "./util.js";

const provider = shopify({ secrets: "s3cret" });

function setup(handler: () => void | Promise<void> = () => undefined, extra: object = {}) {
  const events: TraceEvent[] = [];
  const receiver = createReceiver({
    provider,
    store: new MemoryStore(),
    handlers: { "orders/create": handler },
    onEvent: (e) => void events.push(e),
    ...extra,
  });
  return { receiver, events };
}

describe("receiver: trace hook", () => {
  it("reports a processed delivery with its identity", async () => {
    const { receiver, events } = setup();
    await receiver.handle(shopifyRequest({ id: "t1" }));
    assert.equal(events.length, 1);
    const e = events[0]!;
    assert.equal(e.outcome, "processed");
    assert.equal(e.status, 200);
    assert.equal(e.provider, "shopify");
    assert.equal(e.id, "t1");
    assert.equal(e.topic, "orders/create");
    assert.equal(e.secretIndex, 0);
    assert.equal(e.errorCode, undefined);
    assert.ok(e.durationMs >= 0);
  });

  it("reports a duplicate", async () => {
    const { receiver, events } = setup();
    await receiver.handle(shopifyRequest({ id: "d" }));
    await receiver.handle(shopifyRequest({ id: "d" }));
    assert.deepEqual(events.map((e) => e.outcome), ["processed", "duplicate"]);
  });

  it("reports an ignored topic", async () => {
    const { receiver, events } = setup();
    await receiver.handle(shopifyRequest({ topic: "carts/update" }));
    assert.equal(events[0]?.outcome, "ignored");
    assert.equal(events[0]?.topic, "carts/update");
  });

  it("reports a parallel copy as in_flight with status 409", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const { receiver, events } = setup(() => hold);
    const first = receiver.handle(shopifyRequest({ id: "p" }));
    await new Promise((r) => setImmediate(r));
    await receiver.handle(shopifyRequest({ id: "p" }));
    release();
    await first;
    assert.deepEqual(events.map((e) => [e.outcome, e.status, e.errorCode]), [
      ["in_flight", 409, "duplicate_in_flight"],
      ["processed", 200, undefined],
    ]);
  });

  it("reports a handler failure with the error code but not the message", async () => {
    const { receiver, events } = setup(() => {
      throw new Error("secret detail");
    });
    await receiver.handle(shopifyRequest());
    assert.equal(events[0]?.outcome, "handler_failed");
    assert.equal(events[0]?.status, 500);
    assert.equal(events[0]?.errorCode, "handler_failed");
    assert.ok(!JSON.stringify(events[0]).includes("secret detail"));
  });

  it("reports a store failure", async () => {
    const events: TraceEvent[] = [];
    const receiver = createReceiver({
      provider,
      store: { has: () => { throw new Error("x"); }, add: () => undefined },
      handlers: { "orders/create": () => undefined },
      onEvent: (e) => void events.push(e),
    });
    await receiver.handle(shopifyRequest());
    assert.equal(events[0]?.outcome, "store_failed");
    assert.equal(events[0]?.errorCode, "store_failed");
  });

  describe("rejections", () => {
    it("a bad signature carries the code and no delivery identity", async () => {
      const { receiver, events } = setup();
      await receiver.handle(shopifyRequest({ secret: "wrong", id: "attacker-chosen" }));
      const e = events[0]!;
      assert.equal(e.outcome, "rejected");
      assert.equal(e.status, 401);
      assert.equal(e.errorCode, "signature_invalid");
      assert.equal(e.id, undefined);
      assert.equal(e.provider, undefined);
    });

    it("a wrong method", async () => {
      const { receiver, events } = setup();
      await receiver.handle(shopifyRequest({ method: "GET" }));
      assert.deepEqual([events[0]?.outcome, events[0]?.status, events[0]?.errorCode], ["rejected", 405, "method_not_allowed"]);
    });

    it("an oversized body", async () => {
      const { receiver, events } = setup(undefined, { maxBodyBytes: 5 });
      await receiver.handle(shopifyRequest({ body: "123456789" }));
      assert.deepEqual([events[0]?.outcome, events[0]?.status, events[0]?.errorCode], ["rejected", 413, "body_too_large"]);
    });

    it("an unhandled topic when configured to reject", async () => {
      const { receiver, events } = setup(undefined, { unhandledTopics: "reject" });
      await receiver.handle(shopifyRequest({ topic: "nope/nope" }));
      assert.deepEqual([events[0]?.outcome, events[0]?.status, events[0]?.errorCode, events[0]?.topic], ["rejected", 422, "unhandled_topic", "nope/nope"]);
    });
  });

  describe("a broken hook never changes the response", () => {
    it("ignores a hook that throws", async () => {
      const receiver = createReceiver({
        provider,
        handlers: { "orders/create": () => undefined },
        onEvent: () => {
          throw new Error("logger down");
        },
      });
      assert.equal((await receiver.handle(shopifyRequest())).status, 200);
    });

    it("ignores a hook that rejects, without an unhandled rejection", async () => {
      const unhandled: unknown[] = [];
      const listener = (reason: unknown) => void unhandled.push(reason);
      process.on("unhandledRejection", listener);
      try {
        const receiver = createReceiver({
          provider,
          handlers: { "orders/create": () => undefined },
          onEvent: () => Promise.reject(new Error("async logger down")),
        });
        assert.equal((await receiver.handle(shopifyRequest())).status, 200);
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(unhandled, []);
      } finally {
        process.off("unhandledRejection", listener);
      }
    });

    it("keeps the error response when a hook throws on a rejected request", async () => {
      const receiver = createReceiver({
        provider,
        handlers: {},
        onEvent: () => {
          throw new Error("x");
        },
      });
      assert.equal((await receiver.handle(shopifyRequest({ secret: "wrong" }))).status, 401);
    });
  });

  describe("onError", () => {
    type Reported = { error: WebhookError; event: TraceEvent };
    const collect = () => {
      const reported: Reported[] = [];
      return { reported, onError: (error: WebhookError, event: TraceEvent) => void reported.push({ error, event }) };
    };

    it("hands over what the handler threw, and the sender still sees a generic message", async () => {
      const { reported, onError } = collect();
      const cause = new Error("connection refused");
      const { receiver } = setup(() => Promise.reject(cause), { onError });
      const res = await receiver.handle(shopifyRequest({ id: "e1" }));
      assert.deepEqual(await res.json(), { error: "handler_failed", message: "internal error" });
      assert.equal(reported.length, 1);
      assert.equal(reported[0]?.error.code, "handler_failed");
      assert.equal(reported[0]?.error.cause, cause);
      assert.equal(reported[0]?.event.id, "e1");
      assert.equal(reported[0]?.event.topic, "orders/create");
    });

    it("hands over what the store threw", async () => {
      const { reported, onError } = collect();
      const cause = new Error("disk full");
      const store = { has: () => false, add: () => Promise.reject(cause) };
      const { receiver } = setup(undefined, { onError, store });
      await receiver.handle(shopifyRequest());
      assert.equal(reported[0]?.error.code, "store_failed");
      assert.equal(reported[0]?.error.cause, cause);
    });

    it("works without onEvent", async () => {
      const { reported, onError } = collect();
      const { receiver } = setup(() => Promise.reject(new Error("x")), { onError, onEvent: undefined });
      await receiver.handle(shopifyRequest());
      assert.equal(reported.length, 1);
    });

    it("is not called for accepted or refused requests", async () => {
      const { reported, onError } = collect();
      const { receiver } = setup(undefined, { onError });
      await receiver.handle(shopifyRequest());
      await receiver.handle(shopifyRequest({ secret: "wrong" }));
      await receiver.handle(shopifyRequest({ method: "GET" }));
      assert.deepEqual(reported, []);
    });

    for (const [name, hook] of [
      ["throws", () => { throw new Error("logger down"); }],
      ["rejects", () => Promise.reject(new Error("logger down"))],
    ] as const) {
      it(`does not change the answer when it ${name}`, async () => {
        const { receiver, events } = setup(() => Promise.reject(new Error("x")), { onError: hook });
        assert.equal((await receiver.handle(shopifyRequest())).status, 500);
        assert.equal(events.length, 1);
      });
    }
  });

  it("does nothing when no hook is set", async () => {
    const receiver = createReceiver({ provider, handlers: { "orders/create": () => undefined } });
    assert.equal((await receiver.handle(shopifyRequest())).status, 200);
  });

  it("calls the hook once per request", async () => {
    const { receiver, events } = setup();
    for (let i = 0; i < 5; i++) await receiver.handle(shopifyRequest({ id: `n${i}` }));
    assert.equal(events.length, 5);
  });
});
