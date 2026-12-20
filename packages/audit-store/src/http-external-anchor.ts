import { createHash } from "node:crypto";
import type { ExternalAuditHead, ExternalAuditHeadAnchor } from "./external-anchor.js";
import type { ExternalAuditHeadCas } from "./external-append.js";

export interface HttpExternalAuditHeadCasOptions {
  /** Bearer token is resolved for each request; callers should not persist secrets in this adapter. */
  readonly getAccessToken?: () => string | Promise<string>;
  /** Injected fetch implementation, primarily for testing or platform-specific transports. */
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

export class HttpExternalAuditHeadError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "HttpExternalAuditHeadError";
    this.status = status;
  }
}

function validateLogId(logId: string): void {
  if (typeof logId !== "string" || !logId.trim()) {
    throw new TypeError("logId must be a non-empty string.");
  }
}

function validateHead(head: unknown, logId: string): asserts head is ExternalAuditHead {
  if (!head || typeof head !== "object") {
    throw new TypeError("External audit head response is malformed.");
  }
  const value = head as Partial<ExternalAuditHead>;
  if (value.logId !== logId ||
      !Number.isSafeInteger(value.entryCount) || (value.entryCount ?? 0) < 1 ||
      typeof value.checkpointHeadDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.checkpointHeadDigest) ||
      typeof value.receiptHeadDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.receiptHeadDigest)) {
    throw new TypeError("External audit head response is malformed.");
  }
}

function sameHead(a: ExternalAuditHead | null, b: ExternalAuditHead | null): boolean {
  return a === null ? b === null : b !== null &&
    a.logId === b.logId && a.entryCount === b.entryCount &&
    a.checkpointHeadDigest === b.checkpointHeadDigest &&
    a.receiptHeadDigest === b.receiptHeadDigest;
}

function validateTransition(
  logId: string,
  expected: ExternalAuditHead | null,
  replacement: ExternalAuditHead
): void {
  validateHead(replacement, logId);
  if (expected === null) {
    if (replacement.entryCount !== 1) throw new TypeError("Genesis external head must have entryCount 1.");
    return;
  }
  validateHead(expected, logId);
  if (replacement.entryCount !== expected.entryCount + 1 ||
      replacement.checkpointHeadDigest === expected.checkpointHeadDigest ||
      replacement.receiptHeadDigest === expected.receiptHeadDigest) {
    throw new TypeError("Replacement must extend the expected head by one entry and advance both digests.");
  }
}

function canonicalHead(head: ExternalAuditHead | null): unknown {
  return head === null ? null : {
    logId: head.logId,
    entryCount: head.entryCount,
    checkpointHeadDigest: head.checkpointHeadDigest,
    receiptHeadDigest: head.receiptHeadDigest
  };
}

/**
 * HTTP adapter for a service implementing Shakeflake's external-head CAS protocol.
 *
 * GET /v1/audit-heads/{logId}: 200 { "head": ExternalAuditHead } or 404.
 * POST /v1/audit-heads/{logId}/compare-and-swap: body { expected, replacement };
 * the service returns 200/204 after durable commit or 409 for a stale predecessor.
 *
 * A network failure after POST is ambiguous by nature. This adapter never retries
 * a CAS automatically; callers must read the head and use the append-resume
 * protocol to determine whether the operation committed.
 */
export class HttpExternalAuditHeadCas implements ExternalAuditHeadCas, ExternalAuditHeadAnchor {
  readonly #baseUrl: URL;
  readonly #getAccessToken: (() => string | Promise<string>) | undefined;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #headers: Readonly<Record<string, string>>;

  constructor(baseUrl: string | URL, options: HttpExternalAuditHeadCasOptions = {}) {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
      throw new TypeError("External audit head service must use HTTPS (HTTP is allowed only for loopback tests).");
    }
    if (url.search || url.hash) throw new TypeError("baseUrl must not contain a query or fragment.");
    if (url.username || url.password) throw new TypeError("baseUrl must not embed credentials.");
    url.pathname = url.pathname.replace(/\/+$/, "");
    this.#baseUrl = url;
    this.#getAccessToken = options.getAccessToken;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#headers = options.headers ?? {};
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1) {
      throw new TypeError("timeoutMs must be a positive safe integer.");
    }
  }

  #endpoint(logId: string): string {
    return `${this.#baseUrl.toString().replace(/\/$/, "")}/v1/audit-heads/${encodeURIComponent(logId)}`;
  }

  async #request(url: string, init: RequestInit): Promise<Response> {
    const token = await this.#getAccessToken?.();
    const headers = new Headers(this.#headers);
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    headers.set("accept", "application/json");
    if (init.body !== undefined) headers.set("content-type", "application/json");
    if (token) headers.set("authorization", `Bearer ${token}`);
    try {
      return await this.#fetch(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(this.#timeoutMs)
      });
    } catch (error) {
      throw new HttpExternalAuditHeadError(
        error instanceof Error ? `External audit head request failed: ${error.message}` : "External audit head request failed."
      );
    }
  }

  async read(logId: string): Promise<ExternalAuditHead | null> {
    validateLogId(logId);
    const response = await this.#request(this.#endpoint(logId), { method: "GET" });
    if (response.status === 404) return null;
    if (response.status !== 200) {
      throw new HttpExternalAuditHeadError(`External audit head read failed with HTTP ${response.status}.`, response.status);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new HttpExternalAuditHeadError("External audit head service returned invalid JSON.", response.status);
    }
    const head = payload && typeof payload === "object" && "head" in payload
      ? (payload as { head: ExternalAuditHead }).head
      : undefined;
    validateHead(head, logId);
    return Object.freeze({
      logId: head.logId,
      entryCount: head.entryCount,
      checkpointHeadDigest: head.checkpointHeadDigest,
      receiptHeadDigest: head.receiptHeadDigest
    });
  }

  async compareAndSwap(
    logId: string,
    expected: ExternalAuditHead | null,
    replacement: ExternalAuditHead
  ): Promise<boolean> {
    validateLogId(logId);
    validateTransition(logId, expected, replacement);
    const body = JSON.stringify({
      expected: canonicalHead(expected),
      replacement: canonicalHead(replacement)
    });
    const idempotencyKey = createHash("sha256").update(body, "utf8").digest("hex");
    const response = await this.#request(`${this.#endpoint(logId)}/compare-and-swap`, {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey },
      body
    });
    if (response.status === 409) return false;
    if (response.status === 200 || response.status === 204) return true;
    throw new HttpExternalAuditHeadError(
      `External audit head CAS failed with HTTP ${response.status}.`, response.status
    );
  }
}
