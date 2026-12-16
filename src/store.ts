/**
 * Remembers which deliveries have been processed. Implement this on top of Redis,
 * SQL or any shared store when more than one process receives webhooks.
 *
 * Methods may be synchronous or return a promise.
 */
export interface IdempotencyStore {
  /** True when the key was added and has not expired. */
  has(key: string): boolean | Promise<boolean>;
  /** Remember the key for `ttlMs` milliseconds. Adding an existing key refreshes it. */
  add(key: string, ttlMs: number): void | Promise<void>;
}

export interface MemoryStoreOptions {
  /** Clock in milliseconds, injectable for tests. Defaults to `Date.now`. */
  now?: () => number;
}

export function assertTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError("ttlMs must be a positive, finite number of milliseconds");
  }
}

/** A process-local store. Entries expire after their TTL. */
export class MemoryStore implements IdempotencyStore {
  private readonly entries = new Map<string, number>();
  private readonly now: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  has(key: string): boolean {
    const expiresAt = this.entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  add(key: string, ttlMs: number): void {
    assertTtl(ttlMs);
    // Delete first so a refreshed key moves to the end of the insertion order.
    this.entries.delete(key);
    this.entries.set(key, this.now() + ttlMs);
  }

  /** Number of stored entries, including any that have expired but not been touched yet. */
  get size(): number {
    return this.entries.size;
  }
}
