import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STATUS_BY_CODE, WebhookError, errorResponse, isWebhookError } from "../src/index.js";
import type { WebhookErrorCode } from "../src/index.js";

const expected: Array<[WebhookErrorCode, number]> = [
  ["method_not_allowed", 405],
  ["body_too_large", 413],
  ["body_incomplete", 400],
  ["malformed", 400],
  ["signature_missing", 401],
  ["signature_invalid", 401],
  ["timestamp_outside_tolerance", 401],
  ["unhandled_topic", 422],
  ["duplicate_in_flight", 409],
  ["handler_failed", 500],
  ["store_failed", 500],
  ["internal_error", 500],
];

describe("WebhookError", () => {
  for (const [code, status] of expected) {
    it(`${code} maps to HTTP ${status}`, () => {
      const error = new WebhookError(code, "boom");
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      assert.equal(STATUS_BY_CODE[code], status);
    });
  }

  it("covers every code in the table", () => {
    assert.equal(Object.keys(STATUS_BY_CODE).length, expected.length);
  });

  it("keeps the cause and the headers", () => {
    const cause = new Error("root");
    const error = new WebhookError("method_not_allowed", "no", { cause, headers: { allow: "POST" } });
    assert.equal(error.cause, cause);
    assert.deepEqual({ ...error.headers }, { allow: "POST" });
  });

  it("is an Error and is recognised by isWebhookError", () => {
    const error = new WebhookError("malformed", "bad");
    assert.ok(error instanceof Error);
    assert.equal(error.name, "WebhookError");
    assert.ok(isWebhookError(error));
    assert.equal(isWebhookError(new Error("x")), false);
    assert.equal(isWebhookError("malformed"), false);
  });
});

describe("errorResponse", () => {
  it("renders client errors with their message", async () => {
    const res = errorResponse(new WebhookError("signature_invalid", "signature does not match"));
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.deepEqual(await res.json(), { error: "signature_invalid", message: "signature does not match" });
  });

  it("hides the message of server errors", async () => {
    const res = errorResponse(new WebhookError("handler_failed", "database password is hunter2"));
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "handler_failed", message: "internal error" });
  });

  it("passes extra headers through", () => {
    const res = errorResponse(new WebhookError("duplicate_in_flight", "busy", { headers: { "retry-after": "5" } }));
    assert.equal(res.status, 409);
    assert.equal(res.headers.get("retry-after"), "5");
  });
});
