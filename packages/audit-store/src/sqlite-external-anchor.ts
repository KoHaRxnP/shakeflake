import { DatabaseSync } from "node:sqlite";
import type { ExternalAuditHead, ExternalAuditHeadAnchor } from "./external-anchor.js";
import type { ExternalAuditHeadCas } from "./external-append.js";

export class SqliteExternalAuditHeadConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqliteExternalAuditHeadConflictError";
  }
}

function validateHead(head: ExternalAuditHead): void {
  if (!head || typeof head.logId !== "string" || !head.logId.trim() ||
      !Number.isSafeInteger(head.entryCount) || head.entryCount < 1 ||
      !/^[a-f0-9]{64}$/.test(head.checkpointHeadDigest) ||
      !/^[a-f0-9]{64}$/.test(head.receiptHeadDigest)) {
    throw new TypeError("External audit head is malformed.");
  }
}

function sameHead(a: ExternalAuditHead | null, b: ExternalAuditHead | null): boolean {
  return a === null ? b === null : b !== null &&
    a.logId === b.logId && a.entryCount === b.entryCount &&
    a.checkpointHeadDigest === b.checkpointHeadDigest &&
    a.receiptHeadDigest === b.receiptHeadDigest;
}

/**
 * SQLite-backed atomic CAS adapter for an independently managed head database.
 *
 * Use a distinct DatabaseSync connection and preferably a separately managed
 * database/service from the primary audit store. This adapter provides atomic
 * compare-and-swap, not protection against an administrator rolling back or
 * replacing this database. For adversarial rollback resistance, use an
 * independently controlled remote service or hardware-backed trust domain.
 */
export class SqliteExternalAuditHeadCas implements ExternalAuditHeadCas, ExternalAuditHeadAnchor {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS shakeflake_external_audit_heads (
        log_id TEXT PRIMARY KEY,
        entry_count INTEGER NOT NULL CHECK (entry_count >= 1),
        checkpoint_head_digest TEXT NOT NULL,
        receipt_head_digest TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  async read(logId: string): Promise<ExternalAuditHead | null> {
    if (!logId.trim()) throw new TypeError("logId must be non-empty.");
    return this.#read(logId);
  }

  #read(logId: string): ExternalAuditHead | null {
    const row = this.#db.prepare(`
      SELECT log_id, entry_count, checkpoint_head_digest, receipt_head_digest
      FROM shakeflake_external_audit_heads WHERE log_id = ?
    `).get(logId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const head = Object.freeze({
      logId: String(row.log_id),
      entryCount: Number(row.entry_count),
      checkpointHeadDigest: String(row.checkpoint_head_digest),
      receiptHeadDigest: String(row.receipt_head_digest)
    });
    validateHead(head);
    return head;
  }
  async compareAndSwap(
    logId: string,
    expected: ExternalAuditHead | null,
    replacement: ExternalAuditHead
  ): Promise<boolean> {
    if (!logId.trim()) throw new TypeError("logId must be non-empty.");
    validateHead(replacement);
    if (replacement.logId !== logId) throw new TypeError("Replacement logId does not match CAS key.");
    if (expected) {
      validateHead(expected);
      if (expected.logId !== logId || replacement.entryCount !== expected.entryCount + 1 ||
          replacement.checkpointHeadDigest === expected.checkpointHeadDigest ||
          replacement.receiptHeadDigest === expected.receiptHeadDigest) {
        throw new TypeError("Replacement must extend the expected head by one entry and advance both digests.");
      }
    } else if (replacement.entryCount !== 1) {
      throw new TypeError("Genesis external head must have entryCount 1.");
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.#read(logId);
      if (!sameHead(current, expected)) {
        this.#db.exec("ROLLBACK");
        return false;
      }
      this.#db.prepare(`
        INSERT INTO shakeflake_external_audit_heads
          (log_id, entry_count, checkpoint_head_digest, receipt_head_digest, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(log_id) DO UPDATE SET
          entry_count=excluded.entry_count,
          checkpoint_head_digest=excluded.checkpoint_head_digest,
          receipt_head_digest=excluded.receipt_head_digest,
          updated_at=excluded.updated_at
      `).run(logId, replacement.entryCount, replacement.checkpointHeadDigest,
        replacement.receiptHeadDigest, new Date().toISOString());
      this.#db.exec("COMMIT");
      return true;
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }
}
