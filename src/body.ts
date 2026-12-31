import { WebhookError } from "./errors.js";

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

function assertLimit(maxBytes: number): void {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError("maxBodyBytes must be a positive integer");
  }
}

function tooLarge(maxBytes: number, cause?: unknown): WebhookError {
  return new WebhookError("body_too_large", `request body exceeds ${maxBytes} bytes`, { cause });
}

/**
 * Read the request body exactly as it was sent. Signatures are computed over
 * these bytes, so they must never be parsed and re-serialised before checking.
 * Reading stops as soon as the limit is exceeded.
 */
export async function readRawBody(request: Request, maxBytes: number = DEFAULT_MAX_BODY_BYTES): Promise<Uint8Array> {
  assertLimit(maxBytes);

  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    throw tooLarge(maxBytes);
  }

  if (request.body === null) return new Uint8Array(0);
  if (request.bodyUsed) {
    // Our side read it, not the sender, so this is not a WebhookError.
    throw new TypeError("the request body was already read. A signature covers the raw bytes: pass the request on unread, or a clone() made before reading.");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let part;
    try {
      part = await reader.read();
    } catch (cause) {
      throw new WebhookError("body_incomplete", "the request body ended before it was complete", { cause });
    }
    if (part.done) break;
    const { value } = part;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge(maxBytes);
    }
    chunks.push(value);
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
