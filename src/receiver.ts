import { DEFAULT_MAX_BODY_BYTES, readRawBody } from "./body.js";
import { WebhookError, errorResponse, isWebhookError } from "./errors.js";
import type { WebhookErrorCode } from "./errors.js";
import type { Provider, VerifiedDelivery } from "./providers/types.js";
import { assertTtl } from "./store.js";
import type { IdempotencyStore } from "./store.js";

export const DEFAULT_IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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

export type TraceOutcome =
  | "processed"
  | "duplicate"
  | "in_flight"
  | "ignored"
  | "rejected"
  | "handler_failed"
  | "store_failed";

/** One line per request, for logs and metrics. It never contains the body or any secret. */
export interface TraceEvent {
  outcome: TraceOutcome;
  /** The HTTP status that was sent back. */
  status: number;
  /** The error code when the request was not accepted. */
  errorCode?: WebhookErrorCode;
  /** Known once the signature has been verified. */
  provider?: string;
  id?: string;
  topic?: string;
  secretIndex?: number;
  durationMs: number;
}

export interface ReceiverOptions {
  provider: Provider;
  /**
   * Handlers by topic. A key is an exact topic (`orders/create`), a prefix ending in `*`
   * (`orders/*`) or `*` for everything else. The most specific match wins: exact, then the
   * longest prefix, then `*`.
   */
  handlers: Readonly<Record<string, WebhookHandler>>;
  /**
   * What to do with a topic that has no handler. `ack` (default) answers 200 so the sender
   * stops retrying; `reject` answers 422 so a missing handler is noticed.
   */
  unhandledTopics?: "ack" | "reject";
  /**
   * Remembers processed deliveries so a retry is acknowledged without running the handler again.
   * Without a store every delivery is handled, including repeats.
   */
  store?: IdempotencyStore;
  /** How long a processed delivery is remembered. Defaults to 7 days. */
  idempotencyTtlMs?: number;
  /** Largest accepted body in bytes. Defaults to 1 MiB. */
  maxBodyBytes?: number;
  /** Clock, injectable for tests. */
  now?: () => Date;
  /** Called once per request after the response is decided. Errors thrown here are ignored. */
  onEvent?: (event: TraceEvent) => void | Promise<void>;
  /**
   * Called when a request is answered with a 5xx, because the sender only sees a generic message.
   * `error.cause` is what your handler or store threw, so it may contain details that `onEvent`
   * leaves out on purpose. Errors thrown here are ignored.
   */
  onError?: (error: WebhookError, event: TraceEvent) => void | Promise<void>;
}

interface TraceState {
  outcome: TraceOutcome;
  delivery?: VerifiedDelivery;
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

async function seen(store: IdempotencyStore, key: string): Promise<boolean> {
  try {
    return await store.has(key);
  } catch (cause) {
    throw new WebhookError("store_failed", "could not read the idempotency store", { cause });
  }
}

/** Pick the handler for a topic: exact, then the longest `prefix*`, then `*`. */
export function resolveHandler(handlers: Readonly<Record<string, WebhookHandler>>, topic: string): WebhookHandler | undefined {
  if (Object.hasOwn(handlers, topic) && !topic.endsWith("*")) return handlers[topic];
  let best: string | undefined;
  for (const pattern of Object.keys(handlers)) {
    if (!pattern.endsWith("*") || pattern === "*") continue;
    const prefix = pattern.slice(0, -1);
    if (topic.startsWith(prefix) && (best === undefined || prefix.length > best.length - 1)) best = pattern;
  }
  if (best !== undefined) return handlers[best];
  return Object.hasOwn(handlers, "*") ? handlers["*"] : undefined;
}

/** Run a hook. A broken logger must never change what the sender sees. */
function notify(hook: () => void | Promise<void>): void {
  try {
    Promise.resolve(hook()).catch(() => undefined);
  } catch {
    /* ignored */
  }
}

export function createReceiver(options: ReceiverOptions): Receiver {
  const { provider, handlers } = options;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const now = options.now ?? (() => new Date());
  const { store } = options;
  const unhandledTopics = options.unhandledTopics ?? "ack";
  if (unhandledTopics !== "ack" && unhandledTopics !== "reject") {
    throw new TypeError('unhandledTopics must be "ack" or "reject"');
  }
  const idempotencyTtlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  assertTtl(idempotencyTtlMs);
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new TypeError("maxBodyBytes must be a positive integer");
  }

  const inFlight = new Set<string>();

  async function process(request: Request, trace: TraceState): Promise<Response> {
    if (request.method !== "POST") {
      throw new WebhookError("method_not_allowed", "webhooks are delivered with POST", { headers: { allow: "POST" } });
    }
    const rawBody = await readRawBody(request, maxBodyBytes);
    const receivedAt = now();
    const delivery = provider.verify({ headers: request.headers, body: rawBody, now: receivedAt });
    trace.delivery = delivery;

    const handler = resolveHandler(handlers, delivery.topic);
    if (handler === undefined) {
      if (unhandledTopics === "reject") throw new WebhookError("unhandled_topic", `no handler for ${delivery.topic}`);
      trace.outcome = "ignored";
      return jsonResponse(200, { status: "ignored" });
    }

    const key = `${delivery.provider}:${delivery.id}`;
    // Claimed before the first await, so two parallel copies of one delivery cannot both pass.
    if (inFlight.has(key)) {
      throw new WebhookError("duplicate_in_flight", "this delivery is already being processed", { headers: { "retry-after": "1" } });
    }
    inFlight.add(key);
    try {
      if (store !== undefined && (await seen(store, key))) {
        trace.outcome = "duplicate";
        return jsonResponse(200, { status: "duplicate" });
      }

      try {
        await handler(buildEvent(delivery, request, rawBody, receivedAt));
      } catch (cause) {
        throw new WebhookError("handler_failed", "handler failed", { cause });
      }

      // Remembered only after the handler succeeded, so a failed delivery is retried.
      if (store !== undefined) {
        try {
          await store.add(key, idempotencyTtlMs);
        } catch (cause) {
          throw new WebhookError("store_failed", "could not record the delivery", { cause });
        }
      }
    } finally {
      inFlight.delete(key);
    }
    trace.outcome = "processed";
    return jsonResponse(200, { status: "processed" });
  }

  function emit(trace: TraceState, response: Response, startedAt: number, error?: WebhookError): void {
    const { onEvent, onError } = options;
    const event: TraceEvent = {
      outcome: trace.outcome,
      status: response.status,
      durationMs: Math.max(0, performance.now() - startedAt),
      ...(error === undefined ? {} : { errorCode: error.code }),
      ...(trace.delivery === undefined
        ? {}
        : { provider: trace.delivery.provider, id: trace.delivery.id, topic: trace.delivery.topic, secretIndex: trace.delivery.secretIndex }),
    };
    if (onEvent !== undefined) notify(() => onEvent(event));
    if (onError !== undefined && error !== undefined && error.status >= 500) notify(() => onError(error, event));
  }

  return {
    async handle(request: Request): Promise<Response> {
      const startedAt = performance.now();
      const trace: TraceState = { outcome: "rejected" };
      try {
        const response = await process(request, trace);
        emit(trace, response, startedAt);
        return response;
      } catch (error) {
        const webhookError = isWebhookError(error) ? error : new WebhookError("internal_error", "unexpected error", { cause: error });
        if (webhookError.code === "handler_failed") trace.outcome = "handler_failed";
        else if (webhookError.code === "store_failed") trace.outcome = "store_failed";
        else if (webhookError.code === "duplicate_in_flight") trace.outcome = "in_flight";
        else trace.outcome = "rejected";
        const response = errorResponse(webhookError);
        emit(trace, response, startedAt, webhookError);
        return response;
      }
    },
  };
}
