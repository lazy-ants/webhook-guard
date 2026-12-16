import { decodeSignature, findMatchingSecret, normalizeSecrets } from "../crypto.js";
import type { Secrets } from "../crypto.js";
import { WebhookError } from "../errors.js";
import type { DeliveryInput, Provider, VerifiedDelivery } from "./types.js";

export interface ShopifyOptions {
  /** App secret(s). Pass several while rotating. */
  secrets: Secrets;
  /**
   * Reject deliveries whose `X-Shopify-Triggered-At` is older than this many seconds, or more
   * than this far in the future. Off by default: Shopify retries failed deliveries for hours, and
   * those retries keep their original time. Combine this with an idempotency store, which is the
   * real replay defence for Shopify.
   */
  maxAgeSeconds?: number;
}

function readTriggeredAt(value: string | null): Date | undefined {
  if (value === null || value.length === 0) return undefined;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? undefined : time;
}

/**
 * Verify Shopify webhooks: `X-Shopify-Hmac-Sha256` is the base64 HMAC-SHA256 of
 * the raw body. The delivery id is `X-Shopify-Webhook-Id` and the topic is
 * `X-Shopify-Topic`.
 */
export function shopify(options: ShopifyOptions): Provider {
  const secrets = normalizeSecrets(options.secrets);
  const { maxAgeSeconds } = options;
  if (maxAgeSeconds !== undefined && (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 0)) {
    throw new TypeError("maxAgeSeconds must be a non-negative number");
  }

  return {
    name: "shopify",
    verify(input: DeliveryInput): VerifiedDelivery {
      const raw = input.headers.get("x-shopify-hmac-sha256");
      if (raw === null || raw.length === 0) {
        throw new WebhookError("signature_missing", "missing X-Shopify-Hmac-Sha256 header");
      }
      const candidate = decodeSignature(raw, "base64");
      const secretIndex = candidate === null ? -1 : findMatchingSecret(secrets, input.body, [candidate]);
      if (secretIndex === -1) {
        throw new WebhookError("signature_invalid", "signature does not match");
      }

      const id = input.headers.get("x-shopify-webhook-id");
      if (id === null || id.length === 0) {
        throw new WebhookError("malformed", "missing X-Shopify-Webhook-Id header");
      }
      const topic = input.headers.get("x-shopify-topic");
      if (topic === null || topic.length === 0) {
        throw new WebhookError("malformed", "missing X-Shopify-Topic header");
      }

      const meta: Record<string, string> = {};
      const optional: Array<[string, string]> = [
        ["shopDomain", "x-shopify-shop-domain"],
        ["apiVersion", "x-shopify-api-version"],
        ["eventId", "x-shopify-event-id"],
      ];
      for (const [key, header] of optional) {
        const value = input.headers.get(header);
        if (value !== null && value.length > 0) meta[key] = value;
      }

      const triggeredAt = readTriggeredAt(input.headers.get("x-shopify-triggered-at"));
      if (maxAgeSeconds !== undefined) {
        if (triggeredAt === undefined) throw new WebhookError("malformed", "missing or invalid X-Shopify-Triggered-At header");
        if (Math.abs(input.now.getTime() - triggeredAt.getTime()) > maxAgeSeconds * 1000) {
          throw new WebhookError("timestamp_outside_tolerance", `delivery is more than ${maxAgeSeconds} seconds from now`);
        }
      }
      return { provider: "shopify", id, topic, secretIndex, meta, ...(triggeredAt === undefined ? {} : { timestamp: triggeredAt }) };
    },
  };
}
