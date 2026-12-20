import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { SqliteHttpAuditHeadService } from "./sqlite-http-service.js";

export interface NodeHttpAuditHeadServerOptions {
  /** Internal URL origin used to construct Fetch Requests; it is not exposed to clients. */
  readonly requestOrigin?: string;
  /** Called when the handler or response bridge fails. Do not log request credentials. */
  readonly onError?: (error: unknown) => void;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade"
]);

function toFetchHeaders(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined || HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

function toFetchRequest(
  incoming: IncomingMessage,
  requestOrigin: string
): Request {
  const method = incoming.method ?? "GET";
  const target = incoming.url ?? "/";
  if (!target.startsWith("/") || target.startsWith("//")) {
    throw new TypeError("Only origin-form HTTP request targets are accepted.");
  }
  const url = new URL(target, requestOrigin);
  const headers = toFetchHeaders(incoming);
  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers });
  }
  const body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
  return new Request(url, {
    method,
    headers,
    body,
    duplex: "half"
  } as RequestInit & { duplex: "half" });
}

async function writeFetchResponse(response: Response, outgoing: ServerResponse): Promise<void> {
  outgoing.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase())) outgoing.setHeader(name, value);
  });
  if (response.body === null || response.status === 204 || response.status === 304) {
    outgoing.end();
    return;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  outgoing.end(bytes);
}

function writeFailure(outgoing: ServerResponse): void {
  if (outgoing.headersSent) {
    outgoing.destroy();
    return;
  }
  outgoing.statusCode = 500;
  outgoing.setHeader("content-type", "application/json; charset=utf-8");
  outgoing.setHeader("cache-control", "no-store");
  outgoing.end(JSON.stringify({ error: "internal_server_error" }));
}

/**
 * Creates a Node.js HTTP server around the Fetch-compatible audit-head handler.
 * The caller owns listening, TLS termination, graceful shutdown, and lifecycle.
 */
export function createNodeHttpAuditHeadServer(
  service: Pick<SqliteHttpAuditHeadService, "handle">,
  options: NodeHttpAuditHeadServerOptions = {}
): Server {
  const requestOrigin = options.requestOrigin ?? "http://shakeflake.internal";
  const parsedOrigin = new URL(requestOrigin);
  if ((parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") ||
      parsedOrigin.pathname !== "/" || parsedOrigin.search || parsedOrigin.hash ||
      parsedOrigin.username || parsedOrigin.password) {
    throw new TypeError("requestOrigin must be an origin without path, query, fragment, or credentials.");
  }

  return createServer((incoming, outgoing) => {
    void (async () => {
      try {
        const request = toFetchRequest(incoming, parsedOrigin.origin);
        const response = await service.handle(request);
        await writeFetchResponse(response, outgoing);
      } catch (error) {
        try {
          options.onError?.(error);
        } catch {
          // Error reporting must not prevent the generic HTTP failure response.
        }
        writeFailure(outgoing);
      }
    })();
  });
}
