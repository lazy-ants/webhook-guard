// A real HTTP server that receives a webhook through the Node adapter, with a file-backed
// store so repeats are still recognised after a restart. Runs offline on a random local port:
// `npx tsx examples/http-server.ts`
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceiver, shopify } from "../src/index.js";
import { FileStore, createNodeHandler } from "../src/node.js";
import { signShopify } from "../src/testing.js";

const SECRET = "example-secret";
const dir = await mkdtemp(join(tmpdir(), "webhook-guard-example-"));
const store = await FileStore.open(join(dir, "deliveries.jsonl"));

const receiver = createReceiver({
  provider: shopify({ secrets: SECRET }),
  store,
  handlers: { "products/update": (event) => console.log(`  handler: product ${event.json<{ id: number }>().id} changed`) },
});

// With Express, mount the same handler on a raw-body route instead:
//   app.post("/webhooks/shopify", express.raw({ type: "*/*" }), createNodeHandler(receiver));
// Do not put express.json() in front of it: the signature covers the exact bytes.
const server = createServer((req, res) => void createNodeHandler(receiver)(req, res));
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/shopify`;

async function post(label: string, body: string, secret = SECRET) {
  const res = await fetch(url, {
    method: "POST",
    body,
    headers: {
      "x-shopify-hmac-sha256": signShopify(secret, body),
      "x-shopify-webhook-id": "wh-example-1",
      "x-shopify-topic": "products/update",
    },
  });
  console.log(`${label}: HTTP ${res.status} ${await res.text()}`);
}

await post("delivery        ", '{"id": 77}');
await post("retry           ", '{"id": 77}');
await post("wrong secret    ", '{"id": 77}', "nope");

await new Promise<void>((resolve) => server.close(() => resolve()));
await store.close();
await rm(dir, { recursive: true, force: true });
