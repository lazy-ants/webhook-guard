import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { WebhookError } from "../src/index.js";
import type { WebhookErrorCode } from "../src/index.js";

export const hmacHex = (secret: string, data: string | Uint8Array) => createHmac("sha256", secret).update(data).digest("hex");
export const hmacB64 = (secret: string, data: string | Uint8Array) => createHmac("sha256", secret).update(data).digest("base64");

export const bytes = (text: string) => new TextEncoder().encode(text);

/** Assert that fn throws a WebhookError with the given code. */
export function expectCode(fn: () => unknown, code: WebhookErrorCode): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof WebhookError, `expected WebhookError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

export const NOW = new Date("2026-06-01T12:00:00.000Z");

export interface ShopifyRequestOptions {
  secret?: string;
  body?: string | Uint8Array;
  topic?: string;
  id?: string;
  method?: string;
  headers?: Record<string, string>;
  /** Override the signature, for example to send a wrong one. */
  signature?: string;
}

/** Build a Shopify-style webhook request for tests. */
export function shopifyRequest(options: ShopifyRequestOptions = {}): Request {
  const body = options.body ?? '{"id":1}';
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-shopify-hmac-sha256": options.signature ?? hmacB64(options.secret ?? "s3cret", body),
    "x-shopify-webhook-id": options.id ?? "wh-1",
    "x-shopify-topic": options.topic ?? "orders/create",
    ...options.headers,
  };
  const method = options.method ?? "POST";
  const init: RequestInit = { method, headers };
  if (method !== "GET" && method !== "HEAD") init.body = body as BodyInit;
  return new Request("https://hooks.example.test/shopify", init);
}
