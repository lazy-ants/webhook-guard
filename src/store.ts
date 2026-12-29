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

export const DEFAULT_MAX_ENTRIES = 10_000;

export interface MemoryStoreOptions {
  /** Clock in milliseconds, injectable for tests. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Most keys to keep. When the limit is reached, expired keys are dropped first and
   * then the oldest ones. Defaults to 10 000. Size it to deliveries per second times the TTL.
   */
  maxEntries?: number;
  /** Least time between scans for expired keys when the store is full. Defaults to 60 000. */
  sweepIntervalMs?: number;
}

export function assertTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError("ttlMs must be a positive, finite number of milliseconds");
  }
}

/** A process-local store. Entries expire after their TTL and the store never grows past its limit. */
export class MemoryStore implements IdempotencyStore {
  private readonly entries = new Map<string, number>();
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly sweepIntervalMs: number;
  private lastSweep: number;
  private evicted = 0;

  constructor(options: MemoryStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
    if (!Number.isInteger(this.maxEntries) || this.maxEntries < 1) {
      throw new TypeError("maxEntries must be a positive integer");
    }
    if (!Number.isFinite(this.sweepIntervalMs) || this.sweepIntervalMs < 0) {
      throw new TypeError("sweepIntervalMs must be a non-negative number");
    }
    this.lastSweep = this.now();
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
    if (this.entries.size > this.maxEntries) this.makeRoom();
  }

  /** Remove every expired key and return how many were removed. */
  sweep(): number {
    const now = this.now();
    let removed = 0;
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= now) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    this.lastSweep = now;
    return removed;
  }

  /** The keys that have not expired, with their expiry time in milliseconds, oldest first. */
  liveEntries(): Array<[string, number]> {
    const now = this.now();
    return [...this.entries].filter(([, expiresAt]) => expiresAt > now);
  }

  /**
   * How many keys were dropped before their TTL because the store was full. A non-zero
   * value means a replayed delivery could be processed again: raise `maxEntries`.
   */
  get evictedBeforeExpiry(): number {
    return this.evicted;
  }

  private makeRoom(): void {
    if (this.now() - this.lastSweep >= this.sweepIntervalMs) this.sweep();
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.entries().next();
      if (oldest.done) return;
      const [key, expiresAt] = oldest.value;
      this.entries.delete(key);
      // Between sweeps the oldest key may have expired already; dropping it loses nothing.
      if (expiresAt > this.now()) this.evicted += 1;
    }
  }

  /** Number of stored entries, including any that have expired but not been touched yet. */
  get size(): number {
    return this.entries.size;
  }
}
