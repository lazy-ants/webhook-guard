import { WebhookError } from "../errors.js";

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
