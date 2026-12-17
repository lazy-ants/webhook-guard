import { decodeSignature, findMatchingSecret, normalizeSecrets } from "../crypto.js";
import type { Secrets } from "../crypto.js";
import { WebhookError } from "../errors.js";
import type { DeliveryInput, Provider, VerifiedDelivery } from "./types.js";

export interface GitHubOptions {
  /** Webhook secret(s). Pass several while rotating. */
  secrets: Secrets;
}

function requiredHeader(headers: Headers, name: string): string {
  const value = headers.get(name);
  if (value === null || value.length === 0) throw new WebhookError("malformed", `missing ${name} header`);
  return value;
}

/**
 * Verify GitHub webhooks: `X-Hub-Signature-256` is `sha256=` plus the hex HMAC-SHA256 of the raw
 * body. The delivery id is `X-GitHub-Delivery` (a redelivery keeps it) and the topic is
 * `X-GitHub-Event`. The older SHA-1 `X-Hub-Signature` header is ignored.
 */
export function github(options: GitHubOptions): Provider {
  const secrets = normalizeSecrets(options.secrets);

  return {
    name: "github",
    verify(input: DeliveryInput): VerifiedDelivery {
      const raw = input.headers.get("x-hub-signature-256");
      if (raw === null || raw.length === 0) {
        throw new WebhookError("signature_missing", "missing X-Hub-Signature-256 header");
      }
      const candidate = raw.startsWith("sha256=") ? decodeSignature(raw.slice(7), "hex") : null;
      const secretIndex = candidate === null ? -1 : findMatchingSecret(secrets, input.body, [candidate]);
      if (secretIndex === -1) {
        throw new WebhookError("signature_invalid", "signature does not match");
      }

      const meta: Record<string, string> = {};
      const hookId = input.headers.get("x-github-hook-id");
      if (hookId !== null && hookId.length > 0) meta["hookId"] = hookId;

      return {
        provider: "github",
        id: requiredHeader(input.headers, "x-github-delivery"),
        topic: requiredHeader(input.headers, "x-github-event"),
        secretIndex,
        meta,
      };
    },
  };
}
