import { createHmac } from "node:crypto";

/**
 * Helpers for testing your own handlers: sign a payload the way a sender would and
 * build the `Request` your server would receive. Not meant for production code.
 */

type Body = string | Uint8Array;

const hmac = (secret: string, data: Body | Buffer) => createHmac("sha256", secret).update(data);

function post(url: string, body: Body, headers: Record<string, string>): Request {
  return new Request(url, { method: "POST", headers, body: body as BodyInit });
}

/** The base64 HMAC-SHA256 that Shopify sends in `X-Shopify-Hmac-Sha256`. */
export function signShopify(secret: string, body: Body): string {
  return hmac(secret, body).digest("base64");
}

/** The `Stripe-Signature` header value for a payload signed at `timestampSeconds`. */
export function signStripe(secret: string, body: Body, timestampSeconds: number = Math.floor(Date.now() / 1000)): string {
  const signature = createHmac("sha256", secret).update(`${timestampSeconds}.`).update(body).digest("hex");
  return `t=${timestampSeconds},v1=${signature}`;
}

/** A hex HMAC-SHA256, with an optional prefix such as `sha256=`. */
export function signHmac(secret: string, body: Body, options: { encoding?: "hex" | "base64"; prefix?: string } = {}): string {
  return `${options.prefix ?? ""}${hmac(secret, body).digest(options.encoding ?? "hex")}`;
}

export interface ShopifyRequestOptions {
  secret: string;
  topic: string;
  /** Request body. Objects are sent as JSON. */
  body: Body | Record<string, unknown>;
  /** Delivery id. Defaults to a random UUID. */
  webhookId?: string;
  shopDomain?: string;
  url?: string;
  headers?: Record<string, string>;
}

function toBody(body: Body | Record<string, unknown>): Body {
  return typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
}

/** A correctly signed Shopify webhook request. */
export function shopifyRequest(options: ShopifyRequestOptions): Request {
  const body = toBody(options.body);
  return post(options.url ?? "https://example.test/webhooks/shopify", body, {
    "content-type": "application/json",
    "x-shopify-hmac-sha256": signShopify(options.secret, body),
    "x-shopify-topic": options.topic,
    "x-shopify-webhook-id": options.webhookId ?? crypto.randomUUID(),
    ...(options.shopDomain === undefined ? {} : { "x-shopify-shop-domain": options.shopDomain }),
    ...options.headers,
  });
}

export interface StripeRequestOptions {
  secret: string;
  /** Event type, for example `payment_intent.succeeded`. */
  type: string;
  /** Event id. Defaults to a random one. */
  id?: string;
  /** Extra fields merged into the event object. */
  data?: Record<string, unknown>;
  /** Unix seconds used for signing. Defaults to now. */
  timestampSeconds?: number;
  url?: string;
  headers?: Record<string, string>;
}

/** A correctly signed Stripe-style webhook request. */
export function stripeRequest(options: StripeRequestOptions): Request {
  const body = JSON.stringify({ id: options.id ?? `evt_${crypto.randomUUID()}`, type: options.type, ...options.data });
  return post(options.url ?? "https://example.test/webhooks/stripe", body, {
    "content-type": "application/json",
    "stripe-signature": signStripe(options.secret, body, options.timestampSeconds),
    ...options.headers,
  });
}

export interface GitHubRequestOptions {
  secret: string;
  /** Event name, for example `push` or `issues`. */
  event: string;
  /** Request body. Objects are sent as JSON. */
  body: Body | Record<string, unknown>;
  /** Delivery id. Defaults to a random UUID. */
  deliveryId?: string;
  url?: string;
  headers?: Record<string, string>;
}

/** A correctly signed GitHub webhook request. */
export function githubRequest(options: GitHubRequestOptions): Request {
  const body = toBody(options.body);
  return post(options.url ?? "https://example.test/webhooks/github", body, {
    "content-type": "application/json",
    "x-hub-signature-256": signHmac(options.secret, body, { prefix: "sha256=" }),
    "x-github-event": options.event,
    "x-github-delivery": options.deliveryId ?? crypto.randomUUID(),
    ...options.headers,
  });
}

/** The `webhook-signature` value of the Standard Webhooks specification. `secret` is base64, `whsec_` optional. */
export function signStandardWebhook(secret: string, id: string, body: Body, timestampSeconds: number = Math.floor(Date.now() / 1000)): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestampSeconds}.`).update(body).digest("base64")}`;
}

export interface StandardWebhookRequestOptions {
  secret: string;
  /** Request body. Objects are sent as JSON. */
  body: Body | Record<string, unknown>;
  /** Value of `webhook-id`. Defaults to a random one. */
  id?: string;
  /** Unix seconds used for signing. Defaults to now. */
  timestampSeconds?: number;
  url?: string;
  headers?: Record<string, string>;
}

/** A correctly signed Standard Webhooks request. */
export function standardWebhookRequest(options: StandardWebhookRequestOptions): Request {
  const body = toBody(options.body);
  const id = options.id ?? `msg_${crypto.randomUUID()}`;
  const timestamp = options.timestampSeconds ?? Math.floor(Date.now() / 1000);
  return post(options.url ?? "https://example.test/webhooks", body, {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signStandardWebhook(options.secret, id, body, timestamp),
    ...options.headers,
  });
}
