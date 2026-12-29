import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { FileStore } from "../src/node.js";

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "webhook-guard-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

let counter = 0;
const file = () => join(dir, `store-${counter++}.jsonl`);
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe("FileStore", () => {
  it("creates the file's directory and starts empty", async () => {
    const store = await FileStore.open(join(dir, "nested", "deeper", "s.jsonl"));
    assert.equal(store.has("a"), false);
    await store.close();
  });

  it("remembers an added key", async () => {
    const store = await FileStore.open(file());
    await store.add("a", 1000);
    assert.equal(store.has("a"), true);
    assert.equal(store.has("b"), false);
    await store.close();
  });

  it("keeps keys across a restart", async () => {
    const path = file();
    const first = await FileStore.open(path);
    await first.add("shopify:1", 60_000);
    await first.add("stripe:evt_2", 60_000);
    await first.close();

    const second = await FileStore.open(path);
    assert.equal(second.has("shopify:1"), true);
    assert.equal(second.has("stripe:evt_2"), true);
    assert.equal(second.has("other"), false);
    await second.close();
  });

  it("does not reload keys that expired while the process was down", async () => {
    const path = file();
    const c = clock();
    const first = await FileStore.open(path, { now: c.now });
    await first.add("short", 100);
    await first.add("long", 100_000);
    await first.close();
    c.advance(5_000);
    const second = await FileStore.open(path, { now: c.now });
    assert.equal(second.has("short"), false);
    assert.equal(second.has("long"), true);
    await second.close();
  });

  it("restores the remaining ttl, not a fresh one", async () => {
    const path = file();
    const c = clock();
    const first = await FileStore.open(path, { now: c.now });
    await first.add("k", 1_000);
    await first.close();
    c.advance(900);
    const second = await FileStore.open(path, { now: c.now });
    assert.equal(second.has("k"), true);
    c.advance(100);
    assert.equal(second.has("k"), false);
    await second.close();
  });

  it("round-trips awkward keys", async () => {
    const path = file();
    const keys = ["line\nbreak", 'quote"inside', "unicode-ключ-🔑", "back\\slash", "tab\tchar", ""];
    const first = await FileStore.open(path);
    for (const k of keys) await first.add(k, 60_000);
    await first.close();
    const second = await FileStore.open(path);
    for (const k of keys) assert.equal(second.has(k), true, JSON.stringify(k));
    await second.close();
  });

  it("writes one JSON line per key", async () => {
    const path = file();
    const c = clock(5_000);
    const store = await FileStore.open(path, { now: c.now });
    await store.add("a", 1000);
    await store.close();
    assert.equal(await readFile(path, "utf8"), '{"k":"a","e":6000}\n');
  });

  it("skips damaged lines and reports how many", async () => {
    const path = file();
    const c = clock();
    await writeFile(
      path,
      [
        JSON.stringify({ k: "good", e: c.now() + 60_000 }),
        "not json at all",
        '{"k":"no-expiry"}',
        '{"e": 5}',
        '{"k": 5, "e": 9999999999999}',
        '"just a string"',
        "null",
        '{"k":"nan","e":"soon"}',
      ].join("\n") + "\n",
    );
    const store = await FileStore.open(path, { now: c.now });
    assert.equal(store.has("good"), true);
    assert.equal(store.skippedLines, 7);
    await store.close();
  });

  it("copes with a half-written last line", async () => {
    const path = file();
    const c = clock();
    await writeFile(path, `${JSON.stringify({ k: "ok", e: c.now() + 1000 })}\n{"k":"cut`);
    const store = await FileStore.open(path, { now: c.now });
    assert.equal(store.has("ok"), true);
    assert.equal(store.skippedLines, 1);
    await store.close();
  });

  it("compacts expired, duplicate and damaged lines when opened", async () => {
    const path = file();
    const c = clock();
    const live = JSON.stringify({ k: "live", e: c.now() + 60_000 });
    await writeFile(
      path,
      [live, live, JSON.stringify({ k: "dead", e: c.now() - 1 }), "garbage"].join("\n") + "\n",
    );
    const store = await FileStore.open(path, { now: c.now });
    await store.close();
    assert.equal(await readFile(path, "utf8"), `${live}\n`);
  });

  it("leaves a clean file alone", async () => {
    const path = file();
    const c = clock();
    const first = await FileStore.open(path, { now: c.now });
    await first.add("a", 60_000);
    await first.add("b", 60_000);
    await first.close();
    const before = await readFile(path, "utf8");
    const second = await FileStore.open(path, { now: c.now });
    await second.close();
    assert.equal(await readFile(path, "utf8"), before);
  });

  it("persists many concurrent adds in order", async () => {
    const path = file();
    const store = await FileStore.open(path);
    await Promise.all(Array.from({ length: 200 }, (_, i) => store.add(`k${i}`, 60_000)));
    await store.close();
    const lines = (await readFile(path, "utf8")).trim().split("\n");
    assert.equal(lines.length, 200);
    assert.deepEqual(lines.map((l) => (JSON.parse(l) as { k: string }).k), Array.from({ length: 200 }, (_, i) => `k${i}`));
  });

  it("respects maxEntries when loading", async () => {
    const path = file();
    const first = await FileStore.open(path);
    for (const k of ["a", "b", "c", "d"]) await first.add(k, 60_000);
    await first.close();
    const second = await FileStore.open(path, { maxEntries: 2 });
    assert.deepEqual(["a", "b", "c", "d"].map((k) => second.has(k)), [false, false, true, true]);
    await second.close();
  });

  it("appends to an existing file written by an earlier run", async () => {
    const path = file();
    const c = clock();
    await appendFile(path, `${JSON.stringify({ k: "earlier", e: c.now() + 60_000 })}\n`);
    const store = await FileStore.open(path, { now: c.now });
    await store.add("later", 60_000);
    await store.close();
    const again = await FileStore.open(path, { now: c.now });
    assert.deepEqual([again.has("earlier"), again.has("later")], [true, true]);
    await again.close();
  });

  it("rejects adds after close", async () => {
    const store = await FileStore.open(file());
    await store.close();
    await assert.rejects(store.add("a", 1000), /closed/);
  });

  it("rejects an invalid ttl", async () => {
    const store = await FileStore.open(file());
    await assert.rejects(async () => store.add("a", 0), TypeError);
    await store.close();
  });

  it("fails to open a path that is a directory", async () => {
    await assert.rejects(FileStore.open(dir));
  });

  it("reports a write failure to the caller and keeps working afterwards", async () => {
    const path = file();
    const store = await FileStore.open(path);
    await store.add("first", 60_000);
    await rm(path);
    await rm(dir, { recursive: true, force: true });
    await assert.rejects(store.add("fails", 60_000));
    await import("node:fs/promises").then(({ mkdir }) => mkdir(dir, { recursive: true }));
    await store.add("recovers", 60_000);
    assert.equal(store.has("recovers"), true);
    await store.close();
  });
});

it("does not let a last line without a newline swallow the next key", async () => {
  const path = file();
  await writeFile(path, JSON.stringify({ k: "first", e: Date.now() + 60_000 }));

  const store = await FileStore.open(path);
  await store.add("second", 60_000);
  await store.close();

  const reopened = await FileStore.open(path);
  assert.equal(reopened.has("first"), true);
  assert.equal(reopened.has("second"), true);
  assert.equal(reopened.skippedLines, 0);
  await reopened.close();
});

describe("FileStore: a long-running process", () => {
  const lineCount = async (path: string) => (await readFile(path, "utf8")).split("\n").length - 1;

  it("keeps the file bounded and loses no live key", async () => {
    const path = file();
    const c = clock();
    const store = await FileStore.open(path, { now: c.now, maxEntries: 100 });
    for (let i = 0; i < 5_000; i++) {
      c.advance(1);
      await store.add(`k${i}`, 50);
    }
    await store.close();
    assert.ok((await lineCount(path)) <= 1_001, `${await lineCount(path)} lines`);

    const reopened = await FileStore.open(path, { now: c.now });
    for (let i = 4_951; i < 5_000; i++) assert.equal(reopened.has(`k${i}`), true, `k${i}`);
    assert.equal(reopened.has("k4900"), false);
    assert.equal(reopened.skippedLines, 0);
    await reopened.close();
  });

  it("keeps every key added at the same time as a rewrite", async () => {
    const path = file();
    const store = await FileStore.open(path);
    // One key refreshed often enough to trigger a rewrite, with new keys queued behind it.
    const repeats = Array.from({ length: 1_500 }, () => store.add("same", 60_000));
    const others = Array.from({ length: 300 }, (_, i) => store.add(`k${i}`, 60_000));
    await Promise.all([...repeats, ...others]);
    await store.close();
    assert.ok((await lineCount(path)) < 1_800);

    const reopened = await FileStore.open(path);
    assert.equal(reopened.has("same"), true);
    for (let i = 0; i < 300; i++) assert.equal(reopened.has(`k${i}`), true, `k${i}`);
    assert.equal(reopened.skippedLines, 0);
    await reopened.close();
  });

  it("keeps accepting keys when the file cannot be rewritten", async () => {
    const path = file();
    await mkdir(`${path}.tmp`); // the rewrite needs this name
    const store = await FileStore.open(path);
    for (let i = 0; i < 1_100; i++) await store.add("same", 60_000);
    await store.add("last", 60_000);
    await store.close();
    assert.equal(await lineCount(path), 1_101);
    assert.match(await readFile(path, "utf8"), /"last"/);
  });
});
