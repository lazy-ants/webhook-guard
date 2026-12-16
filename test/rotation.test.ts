import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { createReceiver, genericHmac, shopify, stripe } from "../src/index.js";
import type { Provider } from "../src/index.js";
import { hmacB64, hmacHex, shopifyRequest } from "./util.js";

// A secret rotation must never drop deliveries: both secrets are accepted
// for as long as the sender may still use the old one.

async function indexes(provider: Provider, build: (secret: string, id: string) => Request, secrets: string[]) {
  const seen: number[] = [];
  const receiver = createReceiver({ provider, handlers: { "*": (e) => void seen.push(e.secretIndex) } });
  const statuses: number[] = [];
  for (const [i, secret] of secrets.entries()) statuses.push((await receiver.handle(build(secret, `r-${i}`))).status);
  return { seen, statuses };
}

describe("secret rotation through the receiver", () => {
  it("shopify: new and old secrets are accepted and reported, a retired one is refused", async () => {
    const { seen, statuses } = await indexes(
      shopify({ secrets: ["new", "old"] }),
      (secret, id) => shopifyRequest({ secret, id }),
      ["new", "old", "retired"],
    );
    assert.deepEqual(statuses, [200, 200, 401]);
    assert.deepEqual(seen, [0, 1]);
  });

  it("stripe: new and old secrets are accepted and reported, a retired one is refused", async () => {
    const T = 1_700_000_000;
    const payload = '{"id":"evt_1","type":"x.y"}';
    const provider = stripe({ secrets: ["whsec_new", "whsec_old"] });
    const seen: number[] = [];
    const receiver = createReceiver({
      provider,
      handlers: { "*": (e) => void seen.push(e.secretIndex) },
      now: () => new Date(T * 1000),
    });
    const send = async (secret: string, id: string) => {
      const body = payload.replace("evt_1", id);
      const sig = createHmac("sha256", secret).update(`${T}.${body}`).digest("hex");
      return (await receiver.handle(new Request("https://x.test/", { method: "POST", body, headers: { "stripe-signature": `t=${T},v1=${sig}` } }))).status;
    };
    assert.deepEqual([await send("whsec_new", "a"), await send("whsec_old", "b"), await send("whsec_gone", "c")], [200, 200, 401]);
    assert.deepEqual(seen, [0, 1]);
  });

  it("generic: both secrets work", async () => {
    const provider = genericHmac({ secrets: ["n", "o"], signatureHeader: "x-sig", deliveryId: ({ headers }) => headers.get("x-id") ?? undefined });
    const seen: number[] = [];
    const receiver = createReceiver({ provider, handlers: { "*": (e) => void seen.push(e.secretIndex) } });
    const send = async (secret: string, id: string) =>
      (await receiver.handle(new Request("https://x.test/", { method: "POST", body: "payload", headers: { "x-sig": hmacHex(secret, "payload"), "x-id": id } }))).status;
    assert.deepEqual([await send("n", "1"), await send("o", "2"), await send("z", "3")], [200, 200, 401]);
    assert.deepEqual(seen, [0, 1]);
  });

  it("the order of secrets decides the reported index, not which signature is valid first", async () => {
    const { seen } = await indexes(shopify({ secrets: ["a", "b", "c"] }), (secret, id) => shopifyRequest({ secret, id }), ["c", "b", "a"]);
    assert.deepEqual(seen, [2, 1, 0]);
  });

  it("a rotation does not make an earlier delivery id look new", async () => {
    let calls = 0;
    const log: string[] = [];
    const { MemoryStore } = await import("../src/index.js");
    const store = new MemoryStore();
    const before = createReceiver({ provider: shopify({ secrets: "old" }), store, handlers: { "*": () => void calls++ } });
    const after = createReceiver({ provider: shopify({ secrets: ["new", "old"] }), store, handlers: { "*": () => void calls++ } });
    log.push(String((await before.handle(shopifyRequest({ secret: "old", id: "same" }))).status));
    log.push(String(((await (await after.handle(shopifyRequest({ secret: "new", id: "same" }))).json()) as { status: string }).status));
    assert.deepEqual(log, ["200", "duplicate"]);
    assert.equal(calls, 1);
  });

  it("a body signed by one secret is not accepted under another secret's signature", async () => {
    const provider = shopify({ secrets: ["a", "b"] });
    const receiver = createReceiver({ provider, handlers: { "*": () => undefined } });
    const res = await receiver.handle(shopifyRequest({ body: "body-1", signature: hmacB64("a", "body-2") }));
    assert.equal(res.status, 401);
  });
});
