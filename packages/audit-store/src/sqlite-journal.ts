import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ExternalAuditAppendJournal, PendingExternalAuditAppend } from "./external-append.js";
import type { ExternalAuditHead } from "./external-anchor.js";
import type { PersistedAuditState } from "./sqlite.js";

export class SqliteJournalConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqliteJournalConflictError";
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sameHead(a: ExternalAuditHead | null, b: ExternalAuditHead | null): boolean {
  return a === null ? b === null : b !== null &&
    a.logId === b.logId && a.entryCount === b.entryCount &&
    a.checkpointHeadDigest === b.checkpointHeadDigest &&
    a.receiptHeadDigest === b.receiptHeadDigest;
}

function stateHead(state: PersistedAuditState | null): ExternalAuditHead | null {
  return state ? {
    logId: state.logId, entryCount: state.entryCount,
    checkpointHeadDigest: state.checkpointHeadDigest,
    receiptHeadDigest: state.receiptHeadDigest
  } : null;
}

function validateState(state: PersistedAuditState): void {
  if (!state || !state.logId?.trim() ||
      !Number.isSafeInteger(state.revision) || state.revision < 1 ||
      !Number.isSafeInteger(state.entryCount) || state.entryCount < 1 ||
      !/^[a-f0-9]{64}$/.test(state.checkpointHeadDigest) ||
      !/^[a-f0-9]{64}$/.test(state.receiptHeadDigest) ||
      !state.serializedLog?.trim() ||
      !Number.isFinite(Date.parse(state.updatedAt))) {
    throw new TypeError("Pending candidate contains invalid persisted audit state.");
  }
  const receipts: unknown = JSON.parse(state.serializedReceipts);
  if (!Array.isArray(receipts) || receipts.length !== state.entryCount ||
      receipts.some(item => typeof item !== "string" || !item.trim())) {
    throw new TypeError("Candidate receipt array must contain one serialized receipt per audit entry.");
  }
}

function validateCandidate(candidate: PendingExternalAuditAppend): void {
  if (!candidate || typeof candidate.operationId !== "string" || !candidate.operationId.trim()) {
    throw new TypeError("operationId must be non-empty.");
  }
  validateState(candidate.state);
  const { state, expected, replacement } = candidate;
  if (!replacement || state.logId !== replacement.logId ||
      state.entryCount !== replacement.entryCount ||
      state.checkpointHeadDigest !== replacement.checkpointHeadDigest ||
      state.receiptHeadDigest !== replacement.receiptHeadDigest) {
    throw new TypeError("Candidate state and replacement head disagree.");
  }
  if (expected && (expected.logId !== replacement.logId ||
      replacement.entryCount !== expected.entryCount + 1 ||
      replacement.checkpointHeadDigest === expected.checkpointHeadDigest ||
      replacement.receiptHeadDigest === expected.receiptHeadDigest)) {
    throw new TypeError("Candidate must extend its expected head and advance both signed digests.");
  }
  if (!expected && replacement.entryCount !== 1) {
    throw new TypeError("Genesis must contain exactly one entry.");
  }
}

function serializeCandidate(candidate: PendingExternalAuditAppend): string {
  const head = (value: ExternalAuditHead | null) => value === null ? null : {
    logId: value.logId,
    entryCount: value.entryCount,
    checkpointHeadDigest: value.checkpointHeadDigest,
    receiptHeadDigest: value.receiptHeadDigest
  };
  return JSON.stringify({
    operationId: candidate.operationId,
    expected: head(candidate.expected),
    replacement: head(candidate.replacement),
    state: {
      logId: candidate.state.logId,
      revision: candidate.state.revision,
      entryCount: candidate.state.entryCount,
      checkpointHeadDigest: candidate.state.checkpointHeadDigest,
      receiptHeadDigest: candidate.state.receiptHeadDigest,
      serializedLog: candidate.state.serializedLog,
      serializedReceipts: candidate.state.serializedReceipts,
      updatedAt: candidate.state.updatedAt
    }
  });
}

function freezeCandidate(candidate: PendingExternalAuditAppend): PendingExternalAuditAppend {
  return Object.freeze({
    operationId: candidate.operationId,
    expected: candidate.expected ? Object.freeze({ ...candidate.expected }) : null,
    replacement: Object.freeze({ ...candidate.replacement }),
    state: Object.freeze({ ...candidate.state })
  });
}

/**
 * SQLite-backed durable journal. Pass the same DatabaseSync connection used
 * by SqliteRegistryAuditStore so staging and finalization share one database.
 */
export class SqliteExternalAuditAppendJournal implements ExternalAuditAppendJournal {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS shakeflake_audit_pending_appends (
        log_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL UNIQUE,
        candidate_json TEXT NOT NULL,
        candidate_sha256 TEXT NOT NULL,
        staged_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shakeflake_audit_committed_operations (
        operation_id TEXT PRIMARY KEY,
        candidate_sha256 TEXT NOT NULL,
        committed_at TEXT NOT NULL
      );
    `);
  }

  async stage(candidate: PendingExternalAuditAppend): Promise<void> {
    validateCandidate(candidate);
    const serialized = serializeCandidate(candidate);
    const candidateDigest = digest(serialized);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const pending = this.#db.prepare(
        "SELECT operation_id, candidate_sha256 FROM shakeflake_audit_pending_appends WHERE log_id = ?"
      ).get(candidate.replacement.logId) as Record<string, unknown> | undefined;
      if (pending) {
        if (pending.operation_id === candidate.operationId && pending.candidate_sha256 === candidateDigest) {
          this.#db.exec("COMMIT");
          return;
        }
        throw new SqliteJournalConflictError("A different operation is already pending for this audit log.");
      }
      const committed = this.#db.prepare(
        "SELECT candidate_sha256 FROM shakeflake_audit_committed_operations WHERE operation_id = ?"
      ).get(candidate.operationId) as Record<string, unknown> | undefined;
      if (committed) {
        if (committed.candidate_sha256 === candidateDigest) {
          this.#db.exec("COMMIT");
          return;
        }
        throw new SqliteJournalConflictError("operationId was committed with different candidate content.");
      }
      const current = this.#readState(candidate.replacement.logId);
      if (!sameHead(stateHead(current), candidate.expected)) {
        throw new SqliteJournalConflictError("Candidate predecessor does not match the active local audit head.");
      }
      if (candidate.state.revision !== (current?.revision ?? 0) + 1) {
        throw new SqliteJournalConflictError("Candidate revision does not immediately follow the active local revision.");
      }
      this.#db.prepare(`
        INSERT INTO shakeflake_audit_pending_appends
          (log_id, operation_id, candidate_json, candidate_sha256, staged_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(candidate.replacement.logId, candidate.operationId, serialized, candidateDigest, new Date().toISOString());
      this.#db.exec("COMMIT");
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  async getPending(logId: string): Promise<PendingExternalAuditAppend | null> {
    if (!logId.trim()) throw new TypeError("logId must be non-empty.");
    const row = this.#db.prepare(
      "SELECT candidate_json, candidate_sha256 FROM shakeflake_audit_pending_appends WHERE log_id = ?"
    ).get(logId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const serialized = String(row.candidate_json);
    if (digest(serialized) !== row.candidate_sha256) {
      throw new Error("Pending append journal SHA-256 integrity check failed.");
    }
    const candidate = JSON.parse(serialized) as PendingExternalAuditAppend;
    validateCandidate(candidate);
    return freezeCandidate(candidate);
  }

  async commit(operationId: string): Promise<void> {
    if (!operationId.trim()) throw new TypeError("operationId must be non-empty.");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db.prepare(`
        SELECT candidate_json, candidate_sha256
        FROM shakeflake_audit_pending_appends WHERE operation_id = ?
      `).get(operationId) as Record<string, unknown> | undefined;
      if (!row) {
        const committed = this.#db.prepare(
          "SELECT operation_id FROM shakeflake_audit_committed_operations WHERE operation_id = ?"
        ).get(operationId);
        if (committed) {
          this.#db.exec("COMMIT");
          return;
        }
        throw new SqliteJournalConflictError("No pending append exists for operationId.");
      }
      const serialized = String(row.candidate_json);
      const candidateDigest = digest(serialized);
      if (candidateDigest !== row.candidate_sha256) {
        throw new Error("Pending append journal SHA-256 integrity check failed.");
      }
      const candidate = JSON.parse(serialized) as PendingExternalAuditAppend;
      validateCandidate(candidate);
      const current = this.#readState(candidate.state.logId);
      if (!sameHead(stateHead(current), candidate.expected) ||
          candidate.state.revision !== (current?.revision ?? 0) + 1) {
        throw new SqliteJournalConflictError("Local head changed after staging; pending append is retained.");
      }
      this.#writeState(candidate.state);
      this.#db.prepare(`
        INSERT INTO shakeflake_audit_committed_operations
          (operation_id, candidate_sha256, committed_at)
        VALUES (?, ?, ?)
      `).run(operationId, candidateDigest, new Date().toISOString());
      this.#db.prepare("DELETE FROM shakeflake_audit_pending_appends WHERE operation_id = ?").run(operationId);
      this.#db.exec("COMMIT");
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  #readState(logId: string): PersistedAuditState | null {
    const row = this.#db.prepare(`
      SELECT l.log_id, l.revision, l.entry_count, l.checkpoint_head_digest,
        l.receipt_head_digest, l.serialized_log, l.serialized_receipts, l.updated_at,
        h.revision AS head_revision, h.entry_count AS head_entry_count,
        h.checkpoint_head_digest AS head_checkpoint_digest,
        h.receipt_head_digest AS head_receipt_digest
      FROM shakeflake_audit_logs l
      LEFT JOIN shakeflake_audit_heads h ON h.log_id = l.log_id
      WHERE l.log_id = ?
    `).get(logId) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (row.head_revision !== row.revision || row.head_entry_count !== row.entry_count ||
        row.head_checkpoint_digest !== row.checkpoint_head_digest ||
        row.head_receipt_digest !== row.receipt_head_digest) {
      throw new Error("Audit log and local head anchor disagree; refusing journal operation.");
    }
    return Object.freeze({
      logId: String(row.log_id), revision: Number(row.revision), entryCount: Number(row.entry_count),
      checkpointHeadDigest: String(row.checkpoint_head_digest), receiptHeadDigest: String(row.receipt_head_digest),
      serializedLog: String(row.serialized_log), serializedReceipts: String(row.serialized_receipts),
      updatedAt: String(row.updated_at)
    });
  }

  #writeState(state: PersistedAuditState): void {
    this.#db.prepare(`
      INSERT INTO shakeflake_audit_logs
        (log_id, revision, entry_count, checkpoint_head_digest, receipt_head_digest,
         serialized_log, serialized_receipts, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(log_id) DO UPDATE SET
        revision=excluded.revision, entry_count=excluded.entry_count,
        checkpoint_head_digest=excluded.checkpoint_head_digest,
        receipt_head_digest=excluded.receipt_head_digest,
        serialized_log=excluded.serialized_log,
        serialized_receipts=excluded.serialized_receipts,
        updated_at=excluded.updated_at
    `).run(state.logId, state.revision, state.entryCount, state.checkpointHeadDigest,
      state.receiptHeadDigest, state.serializedLog, state.serializedReceipts, state.updatedAt);
    this.#db.prepare(`
      INSERT INTO shakeflake_audit_heads
        (log_id, revision, entry_count, checkpoint_head_digest, receipt_head_digest)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(log_id) DO UPDATE SET
        revision=excluded.revision, entry_count=excluded.entry_count,
        checkpoint_head_digest=excluded.checkpoint_head_digest,
        receipt_head_digest=excluded.receipt_head_digest
    `).run(state.logId, state.revision, state.entryCount,
      state.checkpointHeadDigest, state.receiptHeadDigest);
  }
}
