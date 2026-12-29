import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { MemoryStore, assertTtl } from "./store.js";
import type { IdempotencyStore, MemoryStoreOptions } from "./store.js";

/** A running store does not rewrite a file shorter than this. */
const MIN_LINES_TO_COMPACT = 1_000;

export type FileStoreOptions = MemoryStoreOptions;

interface Line {
  k: string;
  e: number;
}

function parseLine(text: string): Line | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return null;
    const { k, e } = value as Record<string, unknown>;
    if (typeof k !== "string" || typeof e !== "number" || !Number.isFinite(e)) return null;
    return { k, e };
  } catch {
    return null;
  }
}

/**
 * A store that survives restarts. Every added key is appended to a JSON Lines file
 * (`{"k":"<key>","e":<expiry ms>}`); reads are served from memory. One process may
 * write a given file: use a shared store such as Redis or SQL for several processes.
 * The file is rewritten without expired and dropped keys when it is opened and again
 * whenever it has grown to more than twice the keys held in memory.
 */
export class FileStore implements IdempotencyStore {
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private skipped = 0;
  /** Lines in the file, including expired and repeated ones. */
  private lines = 0;
  private compactAbove = MIN_LINES_TO_COMPACT;

  private constructor(
    private readonly path: string,
    private readonly memory: MemoryStore,
    private readonly now: () => number,
  ) {}

  /** Open (or create) the file and load the keys that have not expired yet. */
  static async open(path: string, options: FileStoreOptions = {}): Promise<FileStore> {
    const now = options.now ?? Date.now;
    const memory = new MemoryStore({ ...options, now });
    const store = new FileStore(path, memory, now);
    await mkdir(dirname(path), { recursive: true });

    let content = "";
    try {
      content = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const lines = content.split("\n").filter((line) => line.length > 0);
    for (const text of lines) {
      const line = parseLine(text);
      if (line === null) {
        store.skipped += 1;
        continue;
      }
      const remaining = line.e - now();
      if (remaining > 0) memory.add(line.k, remaining);
    }

    store.lines = lines.length;
    // Rewrite the file when it holds expired, duplicate or damaged lines, or when the last line
    // has no newline: the next append would run into it and both keys would be lost.
    if (lines.length > memory.size || (content.length > 0 && !content.endsWith("\n"))) await store.compact();
    return store;
  }

  /** Lines that could not be read when the file was opened. */
  get skippedLines(): number {
    return this.skipped;
  }

  has(key: string): boolean {
    return this.memory.has(key);
  }

  /** Resolves once the key has been written to the file. */
  add(key: string, ttlMs: number): Promise<void> {
    assertTtl(ttlMs);
    if (this.closed) return Promise.reject(new Error("FileStore is closed"));
    this.memory.add(key, ttlMs);
    const line = `${JSON.stringify({ k: key, e: this.now() + ttlMs })}\n`;
    const write = this.queue.then(() => appendFile(this.path, line, { mode: 0o600 }));
    // The caller waits for its own line only; a rewrite runs before the next write.
    this.queue = write.then(() => this.compactIfGrown()).catch(() => undefined);
    return write;
  }

  /** Wait for pending writes. The store cannot be used afterwards. */
  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
  }

  private async compactIfGrown(): Promise<void> {
    this.lines += 1;
    if (this.lines <= this.compactAbove || this.lines <= this.memory.size * 2) return;
    try {
      await this.compact();
      this.compactAbove = MIN_LINES_TO_COMPACT;
    } catch {
      // The old file is still complete. Try again later, not on every key.
      this.compactAbove = this.lines * 2;
    }
  }

  private async compact(): Promise<void> {
    const live = this.memory.liveEntries().map(([k, e]) => JSON.stringify({ k, e }));
    const temp = `${this.path}.tmp`;
    await writeFile(temp, live.length === 0 ? "" : `${live.join("\n")}\n`, { mode: 0o600 });
    await rename(temp, this.path);
    this.lines = live.length;
  }
}
