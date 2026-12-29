import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { WebhookError, errorResponse } from "./errors.js";
import type { Receiver } from "./receiver.js";

/** A request that already carries a body, as `express.raw()` or a body-parsing middleware leaves it. */
type WithBody = IncomingMessage & { body?: unknown };

export class BodyAlreadyParsedError extends Error {
  constructor() {
    super(
      "the request body was already parsed (for example by express.json()). " +
        "A signature covers the raw bytes: mount this handler before the parser or use express.raw({ type: '*/*' }).",
    );
    this.name = "BodyAlreadyParsedError";
  }
}

function isEmptyPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Buffer.isBuffer(value) && !(value instanceof Uint8Array) && Object.keys(value).length === 0;
}

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, value);
  }
  return headers;
}

/** The request URL. The path and `Host` come from the sender, so neither may make this throw. */
function toUrl(req: IncomingMessage): URL {
  const target = req.url ?? "/";
  const host = req.headers.host ?? "localhost";
  const base = URL.canParse(`http://${host}`) ? new URL(`http://${host}`).origin : "http://localhost";
  // Joined, not resolved: resolving would read a path such as `//name/x` as another host.
  if (target.startsWith("/")) return new URL(base + target);
  return URL.canParse(target, base) ? new URL(target, base) : new URL(base);
}

/**
 * Convert a Node request into a Fetch `Request`. The body is streamed, not buffered.
 * Bodies that `express.raw()` already read into a Buffer are used as they are.
 */
export function toFetchRequest(req: IncomingMessage): Request {
  const url = toUrl(req);
  const method = req.method ?? "GET";
  const headers = toHeaders(req);
  const init: RequestInit & { duplex?: "half" } = { method, headers };

  if (method !== "GET" && method !== "HEAD") {
    const parsed = (req as WithBody).body;
    // Body parsers such as express.json() leave `{}` behind when they skipped the request,
    // so an empty plain object on an unread stream still means "not parsed".
    const untouched = parsed === undefined || (isEmptyPlainObject(parsed) && !req.readableEnded);
    if (untouched) {
      init.body = Readable.toWeb(req) as unknown as BodyInit;
      init.duplex = "half";
    } else if (Buffer.isBuffer(parsed) || parsed instanceof Uint8Array) {
      init.body = parsed as BodyInit;
    } else if (typeof parsed === "string") {
      init.body = parsed;
    } else {
      throw new BodyAlreadyParsedError();
    }
  }
  return new Request(url, init);
}

/** Send a Fetch `Response` through a Node response. */
export async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  const body = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, { ...headers, "content-length": String(body.length) });
  res.end(body);
}

export interface NodeHandlerOptions {
  /** Called when the adapter itself fails, for example on a pre-parsed body. Defaults to `console.error`. */
  onError?: (error: unknown) => void;
}

/** Wrap a receiver as a `(req, res)` handler for `http.createServer`, Express or Connect. */
export function createNodeHandler(receiver: Receiver, options: NodeHandlerOptions = {}) {
  const onError = options.onError ?? ((error: unknown) => console.error("[webhook-guard]", error));
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let response: Response;
    try {
      // A Fetch `Request` cannot carry TRACE, so it is refused here like any other method.
      response =
        req.method === "TRACE"
          ? errorResponse(new WebhookError("method_not_allowed", "webhooks are delivered with POST", { headers: { allow: "POST" } }))
          : await receiver.handle(toFetchRequest(req));
    } catch (error) {
      onError(error);
      response = new Response(JSON.stringify({ error: "internal_error", message: "internal error" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    try {
      await writeResponse(res, response);
    } catch (error) {
      onError(error);
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    }
  };
}
