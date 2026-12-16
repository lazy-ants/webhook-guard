// Stripe-style payment events: signature + timestamp tolerance, prefix routing, secret rotation.
// Runs offline: `npx tsx examples/stripe-payments.ts`
import { MemoryStore, createReceiver, stripe } from "../src/index.js";
import { stripeRequest } from "../src/testing.js";

// During a rotation the endpoint accepts both secrets. Put the new one first.
const NEW_SECRET = "whsec_new_example";
const OLD_SECRET = "whsec_old_example";

const paid = new Set<string>();

const receiver = createReceiver({
  provider: stripe({ secrets: [NEW_SECRET, OLD_SECRET], toleranceSeconds: 300 }),
  store: new MemoryStore(),
  handlers: {
    "payment_intent.succeeded": (event) => {
      const intent = event.json<{ id: string; amount?: number }>();
      paid.add(intent.id);
      console.log(`  handler: payment ${intent.id} succeeded (${event.timestamp?.toISOString()})`);
    },
    "invoice.*": (event) => console.log(`  handler: invoice event ${event.topic}`),
  },
  unhandledTopics: "ack",
  onEvent: (e) => console.log(`  trace:   ${e.outcome} -> ${e.status}${e.errorCode ? ` (${e.errorCode})` : ""}${e.secretIndex === 1 ? " [old secret still in use]" : ""}`),
});

const now = Math.floor(Date.now() / 1000);

console.log("1. payment signed with the new secret");
await receiver.handle(stripeRequest({ secret: NEW_SECRET, type: "payment_intent.succeeded", id: "evt_100", data: { amount: 4200 } }));

console.log("2. invoice event signed with the old secret");
await receiver.handle(stripeRequest({ secret: OLD_SECRET, type: "invoice.paid" }));

console.log("3. a captured request replayed an hour later");
await receiver.handle(stripeRequest({ secret: NEW_SECRET, type: "payment_intent.succeeded", id: "evt_101", timestampSeconds: now - 3600 }));

console.log("4. the same event delivered twice");
await receiver.handle(stripeRequest({ secret: NEW_SECRET, type: "payment_intent.succeeded", id: "evt_102", timestampSeconds: now }));
await receiver.handle(stripeRequest({ secret: NEW_SECRET, type: "payment_intent.succeeded", id: "evt_102", timestampSeconds: now }));

console.log(`\npayments recorded: ${paid.size}`);
