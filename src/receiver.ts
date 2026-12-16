import { DEFAULT_MAX_BODY_BYTES, readRawBody } from "./body.js";
import { WebhookError, errorResponse, isWebhookError } from "./errors.js";
import type { Provider, VerifiedDelivery } from "./providers/types.js";

/** A verified delivery handed to a handler. */
export interface WebhookEvent {
  readonly id: string;
  readonly topic: string;
  readonly provider: string;
  readonly receivedAt: Date;
  /** When the sender says the event happened, if it says so. */
  readonly timestamp?: Date;
  readonly headers: Headers;
  /** The body exactly as received. */
  readonly rawBody: Uint8Array;
  readonly meta: Readonly<Record<string, string>>;
  /** Index of the secret that verified the delivery. */
  readonly secretIndex: number;
  /** The body decoded as UTF-8. */
  text(): string;
  /** The body parsed as JSON. Throws a SyntaxError when it is not JSON. */
  json<T = unknown>(): T;
}

export type WebhookHandler = (event: WebhookEvent) => void | Promise<void>;

export interface ReceiverOptions {
  provider: Provider;
  /** Handlers by topic. */
  handlers: Readonly<Record<string, WebhookHandler>>;
  /** Largest accepted body in bytes. Defaults to 1 MiB. */
  maxBodyBytes?: number;
  /** Clock, injectable for tests. */
  now?: () => Date;
}

export interface Receiver {
  /** Handle one request. Works with any runtime that uses the Fetch API. */
  handle(request: Request): Promise<Response>;
}

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function buildEvent(delivery: VerifiedDelivery, request: Request, rawBody: Uint8Array, receivedAt: Date): WebhookEvent {
  const text = () => new TextDecoder().decode(rawBody);
  return {
    id: delivery.id,
    topic: delivery.topic,
    provider: delivery.provider,
    receivedAt,
    ...(delivery.timestamp === undefined ? {} : { timestamp: delivery.timestamp }),
    headers: request.headers,
    rawBody,
    meta: delivery.meta,
    secretIndex: delivery.secretIndex,
    text,
    json: <T = unknown>() => JSON.parse(text()) as T,
  };
}

export function createReceiver(options: ReceiverOptions): Receiver {
  const { provider, handlers } = options;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const now = options.now ?? (() => new Date());
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new TypeError("maxBodyBytes must be a positive integer");
  }

  async function process(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      throw new WebhookError("method_not_allowed", "webhooks are delivered with POST", { headers: { allow: "POST" } });
    }
    const rawBody = await readRawBody(request, maxBodyBytes);
    const receivedAt = now();
    const delivery = provider.verify({ headers: request.headers, body: rawBody, now: receivedAt });

    const handler = Object.hasOwn(handlers, delivery.topic) ? handlers[delivery.topic] : undefined;
    if (handler === undefined) return jsonResponse(200, { status: "ignored" });

    try {
      await handler(buildEvent(delivery, request, rawBody, receivedAt));
    } catch (cause) {
      throw new WebhookError("handler_failed", "handler failed", { cause });
    }
    return jsonResponse(200, { status: "processed" });
  }

  return {
    async handle(request: Request): Promise<Response> {
      try {
        return await process(request);
      } catch (error) {
        if (isWebhookError(error)) return errorResponse(error);
        return errorResponse(new WebhookError("internal_error", "unexpected error", { cause: error }));
      }
    },
  };
}
