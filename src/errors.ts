/** Why a delivery was not accepted. Each code maps to one HTTP status. */
export type WebhookErrorCode =
  | "method_not_allowed"
  | "body_too_large"
  | "body_incomplete"
  | "malformed"
  | "signature_missing"
  | "signature_invalid"
  | "timestamp_outside_tolerance"
  | "unhandled_topic"
  | "duplicate_in_flight"
  | "handler_failed"
  | "store_failed"
  | "internal_error";

export const STATUS_BY_CODE: Readonly<Record<WebhookErrorCode, number>> = {
  method_not_allowed: 405,
  body_too_large: 413,
  body_incomplete: 400,
  malformed: 400,
  signature_missing: 401,
  signature_invalid: 401,
  timestamp_outside_tolerance: 401,
  unhandled_topic: 422,
  duplicate_in_flight: 409,
  handler_failed: 500,
  store_failed: 500,
  internal_error: 500,
};

export interface WebhookErrorOptions {
  cause?: unknown;
  /** Extra response headers, for example `Allow` or `Retry-After`. */
  headers?: Record<string, string>;
}

/** An expected failure while receiving a webhook. */
export class WebhookError extends Error {
  readonly code: WebhookErrorCode;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;

  constructor(code: WebhookErrorCode, message: string, options: WebhookErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "WebhookError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.headers = options.headers ?? {};
  }
}

export function isWebhookError(value: unknown): value is WebhookError {
  return value instanceof WebhookError;
}

/**
 * Render an error as a small JSON response. Server-side failures get a generic
 * message so internal details never reach the sender.
 */
export function errorResponse(error: WebhookError): Response {
  const message = error.status >= 500 ? "internal error" : error.message;
  return new Response(JSON.stringify({ error: error.code, message }), {
    status: error.status,
    headers: { "content-type": "application/json", ...error.headers },
  });
}
