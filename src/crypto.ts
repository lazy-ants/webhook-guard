import { createHmac, timingSafeEqual } from "node:crypto";

export type SecretInput = string | Uint8Array;
/** One signing secret, or several while a secret is being rotated. */
export type Secrets = SecretInput | readonly SecretInput[];
export type SignatureEncoding = "hex" | "base64";

/** Turn the accepted secret shapes into a non-empty list, rejecting empty secrets. */
export function normalizeSecrets(secrets: Secrets): SecretInput[] {
  const list: SecretInput[] = Array.isArray(secrets) ? [...secrets] : [secrets as SecretInput];
  if (list.length === 0) throw new TypeError("at least one signing secret is required");
  for (const secret of list) {
    if (secret.length === 0) throw new TypeError("signing secrets must not be empty");
  }
  return list;
}

export function hmacSha256(secret: SecretInput, data: SecretInput): Buffer {
  return createHmac("sha256", secret).update(data).digest();
}

/**
 * Compare two byte strings in constant time. Inputs of different lengths are
 * unequal; the length of a digest is not a secret.
 */
export function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const HEX = /^[0-9a-fA-F]+$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Strictly decode a signature. Returns null for anything that is not canonical
 * hex or base64, so malformed input can never accidentally compare equal.
 */
export function decodeSignature(value: string, encoding: SignatureEncoding): Buffer | null {
  if (encoding === "hex") {
    if (value.length === 0 || value.length % 2 !== 0 || !HEX.test(value)) return null;
    return Buffer.from(value, "hex");
  }
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64.test(value)) return null;
  const decoded = Buffer.from(value, "base64");
  return decoded.toString("base64") === value ? decoded : null;
}

/**
 * Find which secret produced one of the candidate signatures over `data`.
 * Every secret and candidate is checked (no early exit), and the index of the
 * first matching secret is returned, or -1.
 */
export function findMatchingSecret(
  secrets: readonly SecretInput[],
  data: SecretInput,
  candidates: readonly Uint8Array[],
): number {
  let match = -1;
  secrets.forEach((secret, index) => {
    const expected = hmacSha256(secret, data);
    let hit = false;
    for (const candidate of candidates) {
      if (safeEqual(expected, candidate)) hit = true;
    }
    if (hit && match === -1) match = index;
  });
  return match;
}
