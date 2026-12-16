// A Shopify `orders/create` webhook: verify, ignore repeats, create each order once.
// Runs offline: `npx tsx examples/shopify-orders.ts`
// Note: real Shopify ids can exceed 2^53, which JSON.parse rounds. Read `event.text()` and parse ids as strings if you need them exact.
import { MemoryStore, createReceiver, shopify } from "../src/index.js";
import { shopifyRequest } from "../src/testing.js";

const SECRET = "shpss_example_secret";
const orders = new Map<number, { total: string }>();

const receiver = createReceiver({
  provider: shopify({ secrets: SECRET }),
  store: new MemoryStore(),
  handlers: {
    "orders/create": (event) => {
      const order = event.json<{ id: number; total_price: string }>();
      orders.set(order.id, { total: order.total_price });
      console.log(`  handler: stored order ${order.id} (${order.total_price}) from ${event.meta["shopDomain"] ?? "unknown shop"}`);
    },
  },
  onEvent: (e) => console.log(`  trace:   ${e.outcome} -> ${e.status}${e.errorCode ? ` (${e.errorCode})` : ""}`),
});

const delivery = (secret = SECRET) =>
  shopifyRequest({
    secret,
    topic: "orders/create",
    webhookId: "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043",
    shopDomain: "example.myshopify.com",
    body: { id: 4200000001, total_price: "199.00" },
  });

console.log("1. genuine delivery");
await receiver.handle(delivery());

console.log("2. Shopify retries the same webhook");
await receiver.handle(delivery());

console.log("3. someone posts with the wrong secret");
await receiver.handle(delivery("not-the-secret"));

console.log(`\norders stored: ${orders.size}`);
