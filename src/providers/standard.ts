import { decodeSignature, findMatchingSecret, normalizeSecrets } from "../crypto.js";
import type { SecretInput, Secrets } from "../crypto.js";
import { WebhookError } from "../errors.js";
import type { DeliveryInput, Provider, VerifiedDelivery } from "./types.js";

export const DEFAULT_STANDARD_WEBHOOKS_TOLERANCE_SECONDS = 300;

export interface StandardWebhooksOptions {
  /**
   * Signing secret(s): the base64 string, with or without its `whsec_` prefix, or the raw key bytes.
   * Pass several while rotating.
   */
  secrets: Secrets;
  /**
   * Largest accepted difference, in seconds, between `webhook-timestamp` and now.
   * Defaults to 300. Use `null` to switch the check off.
   */
  toleranceSeconds?: number | null;
}

function decodeSecret(secret: SecretInput): SecretInput {
  if (typeof secret !== "string") return secret;
  const key = decodeSignature(secret.replace(/^whsec_/, ""), "base64");
  // Never echo the secret in the message.
  if (key === null) throw new TypeError("a Standard Webhooks secret must be base64, optionally prefixed with whsec_");
  return key;
}

function requiredHeader(headers: Headers, name: string): string {
  const value = headers.get(name);
  if (value === null || value.length === 0) throw new WebhookError("malformed", `missing ${name} header`);
  return value;
}

/** The `type` field of a JSON payload, which the specification recommends but does not require. */
function payloadType(body: Uint8Array): string | undefined {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    const type = (parsed as { type?: unknown } | null)?.type;
    return typeof type === "string" && type.length > 0 ? type : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Verify webhooks that follow the Standard Webhooks specification (symmetric `v1` signatures):
 * `webhook-signature` holds space separated `v1,<base64>` values, each an HMAC-SHA256 over
 * `${webhook-id}.${webhook-timestamp}.${rawBody}`. The delivery id is `webhook-id`, the topic
 * is the payload's `type`, or `message` without one. Asymmetric `v1a`/`v2a` signatures are ignored.
 */
export function standardWebhooks(options: StandardWebhooksOptions): Provider {
  const secrets = normalizeSecrets(options.secrets).map(decodeSecret);
  const tolerance = options.toleranceSeconds === undefined ? DEFAULT_STANDARD_WEBHOOKS_TOLERANCE_SECONDS : options.toleranceSeconds;
  if (tolerance !== null && (!Number.isFinite(tolerance) || tolerance < 0)) {
    throw new TypeError("toleranceSeconds must be null or a non-negative number");
  }

  return {
    name: "standard-webhooks",
    verify(input: DeliveryInput): VerifiedDelivery {
      const header = input.headers.get("webhook-signature");
      if (header === null || header.length === 0) {
        throw new WebhookError("signature_missing", "missing webhook-signature header");
      }
      const id = requiredHeader(input.headers, "webhook-id");
      const rawTimestamp = requiredHeader(input.headers, "webhook-timestamp");
      if (!/^\d{1,12}$/.test(rawTimestamp)) {
        throw new WebhookError("malformed", "webhook-timestamp is not a whole number of seconds");
      }

      const candidates = header
        .split(" ")
        .filter((item) => item.startsWith("v1,"))
        .map((item) => decodeSignature(item.slice(3), "base64"))
        .filter((value) => value !== null);
      const signedPayload = Buffer.concat([Buffer.from(`${id}.${rawTimestamp}.`), input.body]);
      const secretIndex = candidates.length === 0 ? -1 : findMatchingSecret(secrets, signedPayload, candidates);
      if (secretIndex === -1) {
        throw new WebhookError("signature_invalid", "signature does not match");
      }

      // The timestamp is only trusted once the signature has proved it is genuine.
      const timestamp = Number(rawTimestamp);
      if (tolerance !== null && Math.abs(input.now.getTime() / 1000 - timestamp) > tolerance) {
        throw new WebhookError("timestamp_outside_tolerance", `timestamp is more than ${tolerance} seconds from now`);
      }

      return {
        provider: "standard-webhooks",
        id,
        topic: payloadType(input.body) ?? "message",
        secretIndex,
        timestamp: new Date(timestamp * 1000),
        meta: {},
      };
    },
  };
}
