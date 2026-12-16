import { decodeSignature, findMatchingSecret, normalizeSecrets } from "../crypto.js";
import type { Secrets, SignatureEncoding } from "../crypto.js";
import { WebhookError } from "../errors.js";
import type { DeliveryInput, Provider, VerifiedDelivery } from "./types.js";

export interface GenericHmacOptions {
  secrets: Secrets;
  /** Header that carries the signature. */
  signatureHeader: string;
  /** How the signature is encoded. Defaults to hex. */
  encoding?: SignatureEncoding;
  /** Text before the signature, for example `sha256=`. */
  prefix?: string;
  /** Read the delivery id; deliveries without one are rejected as malformed. */
  deliveryId: (input: Pick<DeliveryInput, "headers" | "body">) => string | undefined;
  /** Read the topic. Defaults to the constant `message`. */
  topic?: (input: Pick<DeliveryInput, "headers" | "body">) => string | undefined;
  /** Provider name used in idempotency keys and logs. Defaults to `generic`. */
  name?: string;
}

/** Verify an HMAC-SHA256 signature over the raw body, for senders without a dedicated provider. */
export function genericHmac(options: GenericHmacOptions): Provider {
  const secrets = normalizeSecrets(options.secrets);
  const encoding = options.encoding ?? "hex";
  const prefix = options.prefix ?? "";
  const name = options.name ?? "generic";

  return {
    name,
    verify(input: DeliveryInput): VerifiedDelivery {
      const raw = input.headers.get(options.signatureHeader);
      if (raw === null || raw.length === 0) {
        throw new WebhookError("signature_missing", `missing ${options.signatureHeader} header`);
      }
      if (!raw.startsWith(prefix)) {
        throw new WebhookError("signature_invalid", "signature does not match");
      }
      const candidate = decodeSignature(raw.slice(prefix.length), encoding);
      const secretIndex = candidate === null ? -1 : findMatchingSecret(secrets, input.body, [candidate]);
      if (secretIndex === -1) {
        throw new WebhookError("signature_invalid", "signature does not match");
      }

      const id = options.deliveryId(input);
      if (id === undefined || id.length === 0) {
        throw new WebhookError("malformed", "delivery id is missing");
      }
      const topic = options.topic?.(input);
      return { provider: name, id, topic: topic === undefined || topic.length === 0 ? "message" : topic, secretIndex, meta: {} };
    },
  };
}
