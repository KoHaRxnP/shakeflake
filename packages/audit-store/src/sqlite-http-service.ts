import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ExternalAuditHead } from "./external-anchor.js";

export interface SqliteHttpAuditHeadServiceHealth {
  readonly status: "healthy" | "unhealthy";
  readonly integrity: "ok" | "failed" | "unavailable";
  readonly schema: "ok" | "missing" | "unavailable";
}

export interface SqliteHttpAuditHeadServiceStatistics {
  readonly logId?: string;
  readonly auditHeadCount: number;
  readonly idempotencyRecordCount: number;
  readonly oldestIdempotencyRecordAt: string | null;
  readonly newestIdempotencyRecordAt: string | null;
}

export type AuditHeadAction = "read" | "compare-and-swap";

export type AuditHeadAuthorization =
  | { readonly status: "authorized"; readonly principalId: string }
  | { readonly status: "unauthenticated" }
  | { readonly status: "forbidden" };

export interface SqliteHttpAuditHeadServiceOptions {
  /** Authenticate and authorize each request before reading or replaying stored data. */
  readonly authorize: (
    request: Request,
    logId: string,
    action: AuditHeadAction
  ) => AuditHeadAuthorization | Promise<AuditHeadAuthorization>;
  readonly maxBodyBytes?: number;
  /** SQLite lock wait per connection; defaults to 5 seconds. */
  readonly busyTimeoutMs?: number;
  readonly now?: () => Date;
}

interface StoredIdempotencyResult {
  readonly bodyDigest: string;
  readonly status: number;
  readonly responseBody: string;
}

async function readBoundedBody(request: Request, maxBytes: number): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new RangeError("request_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function isSqliteBusy(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { readonly code?: unknown; readonly errcode?: unknown; readonly message?: unknown };
  return candidate.errcode === 5 || candidate.errcode === 6 ||
    /SQLITE_BUSY|SQLITE_LOCKED/.test(String(candidate.code ?? candidate.message ?? ""));
}

function databaseBusy(): Response {
  return Response.json({ error: "database_busy" }, {
    status: 503,
    headers: { "cache-control": "no-store", "retry-after": "1" }
  });
}

function json(status: number, value: unknown): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function validHead(value: unknown, logId: string): value is ExternalAuditHead {
  if (!isRecord(value)) return false;
  return value.logId === logId &&
    Number.isSafeInteger(value.entryCount) && Number(value.entryCount) >= 1 &&
    typeof value.checkpointHeadDigest === "string" &&
    /^[a-f0-9]{64}$/.test(value.checkpointHeadDigest) &&
    typeof value.receiptHeadDigest === "string" &&
    /^[a-f0-9]{64}$/.test(value.receiptHeadDigest) &&
    exactKeys(value, ["logId", "entryCount", "checkpointHeadDigest", "receiptHeadDigest"]);
}

function sameHead(a: ExternalAuditHead | null, b: ExternalAuditHead | null): boolean {
  return a === null ? b === null : b !== null &&
    a.logId === b.logId && a.entryCount === b.entryCount &&
    a.checkpointHeadDigest === b.checkpointHeadDigest &&
    a.receiptHeadDigest === b.receiptHeadDigest;
}

function validTransition(
  logId: string,
  expected: ExternalAuditHead | null,
  replacement: unknown
): replacement is ExternalAuditHead {
  if (!validHead(replacement, logId)) return false;
  if (expected === null) return replacement.entryCount === 1;
  return validHead(expected, logId) &&
    replacement.entryCount === expected.entryCount + 1 &&
    replacement.checkpointHeadDigest !== expected.checkpointHeadDigest &&
    replacement.receiptHeadDigest !== expected.receiptHeadDigest;
}

/**
 * Durable reference HTTP service for the external audit-head CAS protocol.
 *
 * The head update and idempotency outcome are committed in one SQLite
 * transaction. Authentication/authorization is injected and runs before
 * idempotency lookup, preventing cross-principal replay of stored outcomes.
 */
export class SqliteHttpAuditHeadService {
  readonly #db: DatabaseSync;
  readonly #authorize: SqliteHttpAuditHeadServiceOptions["authorize"];
  readonly #maxBodyBytes: number;
  readonly #now: () => Date;

  constructor(db: DatabaseSync, options: SqliteHttpAuditHeadServiceOptions) {
    this.#db = db;
    this.#authorize = options.authorize;
    this.#maxBodyBytes = options.maxBodyBytes ?? 16 * 1024;
    this.#now = options.now ?? (() => new Date());
    const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 60_000) {
      throw new TypeError("busyTimeoutMs must be an integer between 0 and 60000.");
    }
    if (!Number.isSafeInteger(this.#maxBodyBytes) || this.#maxBodyBytes < 1) {
      throw new TypeError("maxBodyBytes must be a positive safe integer.");
    }
    // Require SQLite to request a full sync before acknowledging committed writes.
    db.exec("PRAGMA synchronous = FULL;");
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS shakeflake_http_audit_heads (
        log_id TEXT PRIMARY KEY,
        entry_count INTEGER NOT NULL CHECK (entry_count >= 1),
        checkpoint_head_digest TEXT NOT NULL,
        receipt_head_digest TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shakeflake_http_audit_idempotency (
        principal_id TEXT NOT NULL,
        log_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        body_digest TEXT NOT NULL,
        response_status INTEGER NOT NULL,
        response_body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (principal_id, log_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS shakeflake_http_audit_idempotency_created_at
        ON shakeflake_http_audit_idempotency(created_at);
    `);
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/v1\/audit-heads\/([^/]+)(?:\/(compare-and-swap))?$/);
    if (!match || url.search || url.hash) return json(404, { error: "not_found" });

    let logId: string;
    try {
      logId = decodeURIComponent(match[1]!);
    } catch {
      return json(400, { error: "invalid_log_id" });
    }
    if (!logId.trim() || logId.length > 512 || logId.includes("/")) {
      return json(400, { error: "invalid_log_id" });
    }

    const action: AuditHeadAction = match[2] ? "compare-and-swap" : "read";
    if ((action === "read" && request.method !== "GET") ||
        (action === "compare-and-swap" && request.method !== "POST")) {
      return json(405, { error: "method_not_allowed" });
    }

    let authorization: AuditHeadAuthorization;
    try {
      authorization = await this.#authorize(request, logId, action);
    } catch {
      return json(503, { error: "authorization_unavailable" });
    }
    if (authorization.status === "unauthenticated") return json(401, { error: "unauthenticated" });
    if (authorization.status === "forbidden") return json(403, { error: "forbidden" });
    if (authorization.status !== "authorized" ||
        typeof authorization.principalId !== "string" ||
        !authorization.principalId.trim() || authorization.principalId.length > 256 ||
        /[\u0000-\u001f\u007f]/.test(authorization.principalId)) {
      return json(401, { error: "unauthenticated" });
    }

    if (action === "read") {
      const head = this.#readHead(logId);
      return head ? json(200, { head }) : json(404, { error: "head_not_found" });
    }
    return this.#compareAndSwap(request, logId, authorization.principalId);
  }

  /** Run a bounded SQLite integrity and schema check without exposing database errors. */
  healthCheck(): SqliteHttpAuditHeadServiceHealth {
    let integrity: "ok" | "failed" | "unavailable";
    try {
      const rows = this.#db.prepare("PRAGMA quick_check(1)").all() as Array<{ readonly quick_check?: unknown }>;
      integrity = rows.length === 1 && rows[0]?.quick_check === "ok" ? "ok" : "failed";
    } catch {
      integrity = "unavailable";
    }

    let schema: "ok" | "missing" | "unavailable" = "unavailable";
    try {
      const objects = this.#db.prepare(`
        SELECT type, name FROM sqlite_master
        WHERE name IN (
          'shakeflake_http_audit_heads',
          'shakeflake_http_audit_idempotency',
          'shakeflake_http_audit_idempotency_created_at'
        )
      `).all() as Array<{ readonly type: unknown; readonly name: unknown }>;
      const found = new Set(objects.map(row => String(row.name)));
      schema = [
        "shakeflake_http_audit_heads",
        "shakeflake_http_audit_idempotency",
        "shakeflake_http_audit_idempotency_created_at"
      ].every(name => found.has(name)) &&
        objects.some(row => row.name === "shakeflake_http_audit_heads" && row.type === "table") &&
        objects.some(row => row.name === "shakeflake_http_audit_idempotency" && row.type === "table") &&
        objects.some(row => row.name === "shakeflake_http_audit_idempotency_created_at" && row.type === "index")
        ? "ok" : "missing";
    } catch {
      schema = "unavailable";
    }

    return Object.freeze({
      status: integrity === "ok" && schema === "ok" ? "healthy" : "unhealthy",
      integrity,
      schema
    });
  }

  /** Return operational counts without exposing principal IDs or idempotency keys. */
  getStatistics(logId?: string): SqliteHttpAuditHeadServiceStatistics {
    if (logId !== undefined && (typeof logId !== "string" || !logId.trim() || logId.length > 512)) {
      throw new TypeError("logId must be a non-empty string of at most 512 characters.");
    }
    const heads = logId === undefined
      ? this.#db.prepare("SELECT COUNT(*) AS count FROM shakeflake_http_audit_heads").get()
      : this.#db.prepare("SELECT COUNT(*) AS count FROM shakeflake_http_audit_heads WHERE log_id = ?").get(logId);
    const idempotency = logId === undefined
      ? this.#db.prepare("SELECT COUNT(*) AS count, MIN(created_at) AS oldest, MAX(created_at) AS newest FROM shakeflake_http_audit_idempotency").get()
      : this.#db.prepare("SELECT COUNT(*) AS count, MIN(created_at) AS oldest, MAX(created_at) AS newest FROM shakeflake_http_audit_idempotency WHERE log_id = ?").get(logId);
    const headCount = Number((heads as { count: number | bigint }).count);
    const record = idempotency as { count: number | bigint; oldest: string | null; newest: string | null };
    const idempotencyCount = Number(record.count);
    if (!Number.isSafeInteger(headCount) || headCount < 0 ||
        !Number.isSafeInteger(idempotencyCount) || idempotencyCount < 0) {
      throw new Error("SQLite statistics returned an invalid count.");
    }
    return Object.freeze({
      ...(logId === undefined ? {} : { logId }),
      auditHeadCount: headCount,
      idempotencyRecordCount: idempotencyCount,
      oldestIdempotencyRecordAt: record.oldest,
      newestIdempotencyRecordAt: record.newest
    });
  }

  /**
   * Deletes at most `limit` idempotency outcomes strictly older than the
   * caller-selected cutoff. The caller must choose a cutoff beyond the
   * maximum supported client retry/recovery horizon.
   */
  pruneIdempotencyRecords(olderThan: Date, limit = 1_000): number {
    if (!(olderThan instanceof Date) || !Number.isFinite(olderThan.getTime())) {
      throw new TypeError("olderThan must be a valid Date.");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new TypeError("limit must be an integer between 1 and 10000.");
    }
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.#db.prepare(`
        DELETE FROM shakeflake_http_audit_idempotency
        WHERE rowid IN (
          SELECT rowid FROM shakeflake_http_audit_idempotency
          WHERE created_at < ?
          ORDER BY created_at ASC, rowid ASC
          LIMIT ?
        )
      `).run(olderThan.toISOString(), limit) as { readonly changes: number | bigint };
      this.#db.exec("COMMIT");
      return Number(result.changes);
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  #readHead(logId: string): ExternalAuditHead | null {
    const row = this.#db.prepare(`
      SELECT log_id, entry_count, checkpoint_head_digest, receipt_head_digest
      FROM shakeflake_http_audit_heads WHERE log_id = ?
    `).get(logId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const head: ExternalAuditHead = {
      logId: String(row.log_id),
      entryCount: Number(row.entry_count),
      checkpointHeadDigest: String(row.checkpoint_head_digest),
      receiptHeadDigest: String(row.receipt_head_digest)
    };
    if (!validHead(head, logId)) {
      throw new Error("Stored audit head failed integrity validation.");
    }
    return Object.freeze(head);
  }

  async #compareAndSwap(request: Request, logId: string, principalId: string): Promise<Response> {
    const key = request.headers.get("idempotency-key");
    if (!key || !/^[a-f0-9]{64}$/.test(key)) return json(400, { error: "invalid_idempotency_key" });

    const declaredLength = request.headers.get("content-length");
    if (declaredLength !== null &&
        (!/^\d+$/.test(declaredLength) || Number(declaredLength) > this.#maxBodyBytes)) {
      return json(413, { error: "request_too_large" });
    }

    const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") return json(415, { error: "unsupported_media_type" });

    let rawBody: string;
    try {
      rawBody = await readBoundedBody(request, this.#maxBodyBytes);
    } catch (error) {
      return error instanceof RangeError
        ? json(413, { error: "request_too_large" })
        : json(400, { error: "invalid_body" });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return json(400, { error: "invalid_json" });
    }
    if (!isRecord(payload) || !exactKeys(payload, ["expected", "replacement"])) {
      return json(400, { error: "invalid_payload" });
    }
    const expected = payload.expected;
    const replacement = payload.replacement;
    if (expected !== null && !validHead(expected, logId)) {
      return json(400, { error: "invalid_expected_head" });
    }
    if (!validTransition(logId, expected as ExternalAuditHead | null, replacement)) {
      return json(400, { error: "invalid_transition" });
    }

    const bodyDigest = createHash("sha256").update(rawBody, "utf8").digest("hex");
    try {
      this.#db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (isSqliteBusy(error)) return databaseBusy();
      throw error;
    }
    try {
      const prior = this.#db.prepare(`
        SELECT body_digest, response_status, response_body
        FROM shakeflake_http_audit_idempotency
        WHERE principal_id = ? AND log_id = ? AND idempotency_key = ?
      `).get(principalId, logId, key) as Record<string, unknown> | undefined;
      if (prior) {
        this.#db.exec("COMMIT");
        if (prior.body_digest !== bodyDigest) return json(409, { error: "idempotency_key_reused" });
        const status = Number(prior.response_status);
        const body = String(prior.response_body);
        return status === 204
          ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } })
          : new Response(body, { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      }

      const current = this.#readHead(logId);
      const status = sameHead(current, expected as ExternalAuditHead | null) ? 204 : 409;
      const responseBody = status === 204 ? "" : JSON.stringify({ error: "stale_predecessor" });
      if (status === 204) {
        const next = replacement as ExternalAuditHead;
        this.#db.prepare(`
          INSERT INTO shakeflake_http_audit_heads
            (log_id, entry_count, checkpoint_head_digest, receipt_head_digest, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(log_id) DO UPDATE SET
            entry_count=excluded.entry_count,
            checkpoint_head_digest=excluded.checkpoint_head_digest,
            receipt_head_digest=excluded.receipt_head_digest,
            updated_at=excluded.updated_at
        `).run(logId, next.entryCount, next.checkpointHeadDigest,
          next.receiptHeadDigest, this.#now().toISOString());
      }
      this.#db.prepare(`
        INSERT INTO shakeflake_http_audit_idempotency
          (principal_id, log_id, idempotency_key, body_digest, response_status, response_body, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(principalId, logId, key, bodyDigest, status, responseBody, this.#now().toISOString());
      this.#db.exec("COMMIT");
      return status === 204
        ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } })
        : json(409, { error: "stale_predecessor" });
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      if (isSqliteBusy(error)) return databaseBusy();
      throw error;
    }
  }
}
