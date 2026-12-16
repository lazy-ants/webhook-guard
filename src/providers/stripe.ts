import { decodeSignature, findMatchingSecret, normalizeSecrets } from "../crypto.js";
import type { Secrets } from "../crypto.js";
import { WebhookError } from "../errors.js";
import type { DeliveryInput, Provider, VerifiedDelivery } from "./types.js";

export interface ParsedStripeSignature {
  /** Unix time in seconds at which the sender signed the payload. */
  timestamp: number;
  /** Every `v1` signature in the header, in order. Other schemes are ignored. */
  signatures: string[];
}

/**
 * Parse `t=<unix seconds>,v1=<hex>[,v1=<hex>...]`. The header can carry several
 * `v1` values while the sender rotates its secret.
 */
export function parseStripeSignature(header: string): ParsedStripeSignature {
  if (header.trim().length === 0) {
    throw new WebhookError("malformed", "empty Stripe-Signature header");
  }
  let timestamp: number | undefined;
  const signatures: string[] = [];

  for (const item of header.split(",")) {
    const separator = item.indexOf("=");
    if (separator <= 0) {
      throw new WebhookError("malformed", "Stripe-Signature header is not a list of key=value pairs");
    }
    const key = item.slice(0, separator).trim();
    const value = item.slice(separator + 1).trim();
    if (key === "t") {
      if (timestamp !== undefined) throw new WebhookError("malformed", "Stripe-Signature header has more than one timestamp");
      if (!/^\d{1,12}$/.test(value)) throw new WebhookError("malformed", "Stripe-Signature timestamp is not a whole number of seconds");
      timestamp = Number(value);
    } else if (key === "v1") {
      signatures.push(value);
    }
  }

  if (timestamp === undefined) throw new WebhookError("malformed", "Stripe-Signature header has no timestamp");
  if (signatures.length === 0) throw new WebhookError("signature_invalid", "Stripe-Signature header has no v1 signature");
  return { timestamp, signatures };
}

export const DEFAULT_STRIPE_TOLERANCE_SECONDS = 300;

export interface StripeOptions {
  /** Endpoint signing secret(s). Pass several while rotating. */
  secrets: Secrets;
  /**
   * Largest accepted difference, in seconds, between the signed timestamp and now.
   * Defaults to 300. Use `null` to switch the check off.
   */
  toleranceSeconds?: number | null;
}

interface StripeEventShape {
  id: string;
  type: string;
  livemode?: unknown;
  account?: unknown;
  api_version?: unknown;
}

function parseEvent(body: Uint8Array): StripeEventShape {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch (cause) {
    throw new WebhookError("malformed", "body is not valid UTF-8 JSON", { cause });
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new WebhookError("malformed", "body is not a JSON object");
  }
  const event = parsed as Record<string, unknown>;
  if (typeof event["id"] !== "string" || event["id"].length === 0) {
    throw new WebhookError("malformed", "event has no id");
  }
  if (typeof event["type"] !== "string" || event["type"].length === 0) {
    throw new WebhookError("malformed", "event has no type");
  }
  return event as unknown as StripeEventShape;
}

/**
 * Verify Stripe-style webhooks: the `Stripe-Signature` header carries a timestamp
 * and one or more `v1` signatures, each an HMAC-SHA256 over `${timestamp}.${rawBody}`.
 * The delivery id is the event `id` and the topic is the event `type`.
 */
export function stripe(options: StripeOptions): Provider {
  const secrets = normalizeSecrets(options.secrets);
  const tolerance = options.toleranceSeconds === undefined ? DEFAULT_STRIPE_TOLERANCE_SECONDS : options.toleranceSeconds;
  if (tolerance !== null && (!Number.isFinite(tolerance) || tolerance < 0)) {
    throw new TypeError("toleranceSeconds must be null or a non-negative number");
  }

  return {
    name: "stripe",
    verify(input: DeliveryInput): VerifiedDelivery {
      const header = input.headers.get("stripe-signature");
      if (header === null || header.length === 0) {
        throw new WebhookError("signature_missing", "missing Stripe-Signature header");
      }
      const { timestamp, signatures } = parseStripeSignature(header);

      const candidates = signatures.map((value) => decodeSignature(value, "hex")).filter((value) => value !== null);
      const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`), input.body]);
      const secretIndex = candidates.length === 0 ? -1 : findMatchingSecret(secrets, signedPayload, candidates);
      if (secretIndex === -1) {
        throw new WebhookError("signature_invalid", "signature does not match");
      }

      // The timestamp is only trusted once the signature has proved it is genuine.
      if (tolerance !== null && Math.abs(input.now.getTime() / 1000 - timestamp) > tolerance) {
        throw new WebhookError("timestamp_outside_tolerance", `timestamp is more than ${tolerance} seconds from now`);
      }

      const event = parseEvent(input.body);
      const meta: Record<string, string> = {};
      if (typeof event.livemode === "boolean") meta["livemode"] = String(event.livemode);
      if (typeof event.account === "string") meta["account"] = event.account;
      if (typeof event.api_version === "string") meta["apiVersion"] = event.api_version;
      return { provider: "stripe", id: event.id, topic: event.type, secretIndex, timestamp: new Date(timestamp * 1000), meta };
    },
  };
}
