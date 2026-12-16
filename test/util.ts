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
