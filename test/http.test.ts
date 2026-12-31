import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { after, before, describe, it } from "node:test";
import { MemoryStore, createReceiver, shopify } from "../src/index.js";
import type { TraceEvent } from "../src/index.js";
import { BodyAlreadyParsedError, createNodeHandler, toFetchRequest } from "../src/node.js";
import { signShopify } from "../src/testing.js";

const SECRET = "node-secret";
const received: Array<{ id: string; raw: string }> = [];
const adapterErrors: unknown[] = [];

let server: Server;
let base: string;
let parsedMode = false;

before(async () => {
  const receiver = createReceiver({
    provider: shopify({ secrets: SECRET }),
    store: new MemoryStore(),
    maxBodyBytes: 1024,
    handlers: { "orders/create": (e) => void received.push({ id: e.id, raw: e.text() }) },
  });
  const handler = createNodeHandler(receiver, { onError: (e) => void adapterErrors.push(e) });
  server = createServer((req, res) => {
    // Simulates a body-parsing middleware that ran before this handler.
    if (parsedMode) (req as unknown as { body: unknown }).body = { already: "parsed" };
    void handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const send = (body: string, { id = "n1", secret = SECRET, method = "POST", headers = {} as Record<string, string> } = {}) =>
  fetch(`${base}/hook`, {
    method,
    ...(method === "GET" ? {} : { body }),
    headers: {
      "x-shopify-hmac-sha256": signShopify(secret, body),
      "x-shopify-webhook-id": id,
      "x-shopify-topic": "orders/create",
      ...headers,
    },
  });

describe("node adapter over a real http server", () => {
  it("verifies and handles a delivery", async () => {
    const res = await send('{"order":1}', { id: "http-1" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "processed" });
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.deepEqual(received.at(-1), { id: "http-1", raw: '{"order":1}' });
  });

  it("hands over the exact bytes, whitespace and unicode included", async () => {
    const raw = '{ "name": "Zoë ☕",\n  "n": 1.50 }';
    await send(raw, { id: "http-bytes" });
    assert.equal(received.at(-1)?.raw, raw);
  });

  it("acknowledges a repeat as a duplicate", async () => {
    await send("{}", { id: "http-dup" });
    const again = await send("{}", { id: "http-dup" });
    assert.deepEqual(await again.json(), { status: "duplicate" });
  });

  it("rejects a bad signature with 401", async () => {
    const res = await send("{}", { id: "http-bad", secret: "wrong" });
    assert.equal(res.status, 401);
    assert.ok(!received.some((r) => r.id === "http-bad"));
  });

  it("rejects GET with 405 and an Allow header", async () => {
    const res = await send("", { method: "GET" });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  });

  it("rejects an oversized body with 413", async () => {
    const res = await send("x".repeat(5000), { id: "http-big" });
    assert.equal(res.status, 413);
  });

  it("sets content-length to the byte length of the body", async () => {
    const res = await send("{}", { id: "http-len" });
    assert.equal(Number(res.headers.get("content-length")), (await res.text()).length);
  });

  it("answers 500 and reports the error when the body was already parsed", async () => {
    parsedMode = true;
    try {
      const res = await send("{}", { id: "http-parsed" });
      assert.equal(res.status, 500);
      assert.ok(adapterErrors.at(-1) instanceof BodyAlreadyParsedError);
    } finally {
      parsedMode = false;
    }
  });
});

describe("node adapter: requests no webhook sender makes", () => {
  /** `fetch` refuses to send these, so write the bytes and return the status line. */
  const sendRaw = (head: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect((server.address() as AddressInfo).port, "127.0.0.1", () => {
        socket.write(`${head}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      });
      let answer = "";
      socket.on("data", (data) => (answer += data.toString()));
      socket.on("error", reject);
      socket.on("close", () => resolve(answer.split("\r\n")[0] ?? ""));
    });

  const cases: Array<[string, string, RegExp]> = [
    ["a malformed Host header", "POST /hook HTTP/1.1\r\nHost: a b", / 401 /],
    ["a path of two slashes", "POST // HTTP/1.1\r\nHost: x", / 401 /],
    ["an absolute target that is not a URL", "POST http://a:99999/ HTTP/1.1\r\nHost: x", / 401 /],
    ["TRACE", "TRACE /hook HTTP/1.1\r\nHost: x", / 405 /],
  ];
  for (const [name, head, status] of cases) {
    it(`refuses ${name} without reporting an adapter error`, async () => {
      const before = adapterErrors.length;
      assert.match(await sendRaw(head), status);
      assert.equal(adapterErrors.length, before);
    });
  }
});

describe("node adapter: a sender that disconnects", () => {
  it("counts an upload that breaks off as a refused request, not as a server error", async () => {
    const reported: unknown[] = [];
    let resolveEvent!: (event: TraceEvent) => void;
    const traced = new Promise<TraceEvent>((r) => (resolveEvent = r));
    const receiver = createReceiver({
      provider: shopify({ secrets: SECRET }),
      handlers: { "*": () => assert.fail("must not run") },
      onEvent: (e) => resolveEvent(e),
      onError: (e) => void reported.push(e),
    });
    const handler = createNodeHandler(receiver, { onError: (e) => void reported.push(e) });
    let socket: Socket | undefined;
    const local = createServer((req, res) => {
      void handler(req, res);
      req.once("data", () => socket?.destroy());
    });
    await new Promise<void>((r) => local.listen(0, "127.0.0.1", r));
    try {
      socket = connect((local.address() as AddressInfo).port, "127.0.0.1");
      socket.write("POST /hook HTTP/1.1\r\nHost: x\r\nContent-Length: 500\r\n\r\nabc");
      const event = await traced;
      assert.deepEqual([event.outcome, event.status, event.errorCode], ["rejected", 400, "body_incomplete"]);
      assert.deepEqual(reported, []);
    } finally {
      await new Promise<void>((r) => local.close(() => r()));
    }
  });
});

describe("toFetchRequest", () => {
  const fake = (over: Record<string, unknown>) =>
    ({ method: "POST", url: "/a/b?x=1", headers: { host: "example.test", "x-multi": ["a", "b"] }, ...over }) as never;

  it("builds the url from host and path", () => {
    assert.equal(toFetchRequest(fake({ body: Buffer.from("x") })).url, "http://example.test/a/b?x=1");
  });
  it("keeps a path that starts with two slashes on the same host", () => {
    assert.equal(toFetchRequest(fake({ url: "//other.test/x", method: "GET" })).url, "http://example.test//other.test/x");
  });
  it("joins repeated headers", () => {
    assert.equal(toFetchRequest(fake({ body: Buffer.from("x") })).headers.get("x-multi"), "a, b");
  });
  it("uses a Buffer body left by express.raw()", async () => {
    assert.equal(await toFetchRequest(fake({ body: Buffer.from("raw bytes") })).text(), "raw bytes");
  });
  it("uses a string body", async () => {
    assert.equal(await toFetchRequest(fake({ body: "text" })).text(), "text");
  });
  it("refuses a body that a JSON parser already turned into an object", () => {
    assert.throws(() => toFetchRequest(fake({ body: { a: 1 } })), BodyAlreadyParsedError);
  });
  it("does not attach a body to a GET", () => {
    assert.equal(toFetchRequest(fake({ method: "GET" })).body, null);
  });
  it("falls back to localhost without a host header", () => {
    assert.equal(toFetchRequest(fake({ headers: {}, method: "GET" })).url, "http://localhost/a/b?x=1");
  });
});
