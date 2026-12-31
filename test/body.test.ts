import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_MAX_BODY_BYTES, readRawBody } from "../src/body.js";
import { WebhookError } from "../src/index.js";

const post = (body?: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request("https://example.test/hook", { method: "POST", ...(body === undefined ? {} : { body }), headers });

function chunked(parts: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = parts[i++];
      if (part) controller.enqueue(part);
      else controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe("readRawBody", () => {
  it("returns the bytes of a small body", async () => {
    assert.equal(new TextDecoder().decode(await readRawBody(post("hello"))), "hello");
  });

  it("returns an empty array when there is no body", async () => {
    const empty = await readRawBody(new Request("https://example.test/hook", { method: "POST" }));
    assert.equal(empty.length, 0);
  });

  it("keeps binary bytes untouched", async () => {
    const bytes = Uint8Array.from([0, 255, 254, 128, 10, 13, 0]);
    assert.deepEqual(await readRawBody(post(bytes)), bytes);
  });

  it("keeps whitespace and key order exactly as sent", async () => {
    const raw = '{ "b": 1,   "a": 2 }\n';
    assert.equal(new TextDecoder().decode(await readRawBody(post(raw))), raw);
  });

  it("concatenates a chunked stream in order", async () => {
    const stream = chunked([Uint8Array.from([1, 2]), Uint8Array.from([3]), Uint8Array.from([4, 5])]);
    const req = new Request("https://example.test/hook", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    assert.deepEqual(await readRawBody(req), Uint8Array.from([1, 2, 3, 4, 5]));
  });

  it("accepts a body of exactly the limit", async () => {
    assert.equal((await readRawBody(post("x".repeat(10)), 10)).length, 10);
  });

  it("rejects a body one byte over the limit", async () => {
    await assert.rejects(readRawBody(post("x".repeat(11)), 10), (e: unknown) => {
      assert.ok(e instanceof WebhookError);
      assert.equal(e.code, "body_too_large");
      assert.equal(e.status, 413);
      return true;
    });
  });

  it("stops reading and cancels the stream once the limit is exceeded", async () => {
    let cancelled = false;
    const stream = chunked([new Uint8Array(6), new Uint8Array(6), new Uint8Array(6)], () => {
      cancelled = true;
    });
    const req = new Request("https://example.test/hook", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    await assert.rejects(readRawBody(req, 10), /exceeds 10 bytes/);
    assert.equal(cancelled, true);
  });

  it("rejects early from a declared content-length without reading", async () => {
    let opened = false;
    const req = {
      headers: new Headers({ "content-length": "5000" }),
      body: {
        getReader() {
          opened = true;
          throw new Error("must not be read");
        },
      },
    } as unknown as Request;
    await assert.rejects(readRawBody(req, 100), /exceeds 100 bytes/);
    assert.equal(opened, false);
  });

  it("ignores a content-length that is not a number", async () => {
    const req = {
      headers: new Headers({ "content-length": "abc" }),
      body: new Blob(["ok"]).stream(),
    } as unknown as Request;
    assert.equal(new TextDecoder().decode(await readRawBody(req, 100)), "ok");
  });

  it("reports a stream that breaks off as body_incomplete and keeps the cause", async () => {
    const cause = new Error("aborted");
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(cause);
        else controller.enqueue(Uint8Array.from([1]));
        sent = true;
      },
    });
    const req = new Request("https://example.test/hook", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    await assert.rejects(readRawBody(req), (e: unknown) => {
      assert.ok(e instanceof WebhookError);
      assert.equal(e.code, "body_incomplete");
      assert.equal(e.status, 400);
      assert.equal(e.cause, cause);
      return true;
    });
  });

  it("says so when the body was already read, instead of blaming the sender", async () => {
    const req = post("{}");
    await req.text();
    await assert.rejects(readRawBody(req), { name: "TypeError", message: /already read/ });
  });

  it("uses a 1 MiB default limit", () => {
    assert.equal(DEFAULT_MAX_BODY_BYTES, 1024 * 1024);
  });

  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`rejects the invalid limit ${bad}`, async () => {
      await assert.rejects(readRawBody(post("x"), bad), TypeError);
    });
  }
});
