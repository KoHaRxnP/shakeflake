
import { DatabaseSync } from "node:sqlite";

export interface AuditStoreExpectedHead {
  readonly revision: number;
  readonly entryCount: number;
  readonly receiptHeadDigest: string;
}

export interface PersistedAuditState {
  readonly logId: string;
  readonly revision: number;
  readonly entryCount: number;
  readonly checkpointHeadDigest: string;
  readonly receiptHeadDigest: string;
  readonly serializedLog: string;
  /** Canonical JSON array of serialized RegistryAuditHeadReceipt values. */
  readonly serializedReceipts: string;
  readonly updatedAt: string;
}

export interface AuditStoreAppend {
  readonly logId: string;
  readonly expected: AuditStoreExpectedHead | null;
  readonly entryCount: number;
  readonly checkpointHeadDigest: string;
  readonly receiptHeadDigest: string;
  readonly serializedLog: string;
  readonly serializedReceipts: string;
  readonly updatedAt: string;
}

export class AuditStoreConflictError extends Error {
  constructor(message = "The persisted audit head changed; reload and rebuild the signed append.") {
    super(message);
    this.name = "AuditStoreConflictError";
  }
}

function assertNonEmpty(value: string, name: string): void {
  if (!value.trim()) throw new TypeError(`${name} must be non-empty.`);
}

function assertDigest(value: string, name: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new TypeError(`${name} must be a lowercase SHA-256 digest.`);
}

function parseReceiptArray(serialized: string): void {
  const parsed: unknown = JSON.parse(serialized);
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some(item => typeof item !== "string" || !item.trim())) {
    throw new TypeError("serializedReceipts must be a non-empty JSON array of serialized receipts.");
  }
}

/**
 * Durable SQLite storage for a single audit log per logId.
 *
 * The local head row is transactionally coupled to the log row to detect
 * accidental divergence and stale writers. It is NOT an independent security
 * anchor: rollback or replacement of the entire SQLite database can roll back
 * both rows. Keep a receipt digest in a separately controlled system when
 * rollback resistance is required.
 */
export class SqliteRegistryAuditStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS shakeflake_audit_logs (
        log_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        entry_count INTEGER NOT NULL CHECK (entry_count >= 1),
        checkpoint_head_digest TEXT NOT NULL,
        receipt_head_digest TEXT NOT NULL,
        serialized_log TEXT NOT NULL,
        serialized_receipts TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shakeflake_audit_heads (
        log_id TEXT PRIMARY KEY REFERENCES shakeflake_audit_logs(log_id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        entry_count INTEGER NOT NULL,
        checkpoint_head_digest TEXT NOT NULL,
        receipt_head_digest TEXT NOT NULL
      );
    `);
  }

  read(logId: string): PersistedAuditState | null {
    assertNonEmpty(logId, "logId");
    const row = this.#db.prepare(`
      SELECT l.log_id, l.revision, l.entry_count, l.checkpoint_head_digest,
             l.receipt_head_digest, l.serialized_log, l.serialized_receipts,
             l.updated_at, h.revision AS head_revision, h.entry_count AS head_entry_count,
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
      throw new Error("Audit log and local head anchor disagree; refusing to load state.");
    }
    const state: PersistedAuditState = Object.freeze({
      logId: String(row.log_id),
      revision: Number(row.revision),
      entryCount: Number(row.entry_count),
      checkpointHeadDigest: String(row.checkpoint_head_digest),
      receiptHeadDigest: String(row.receipt_head_digest),
      serializedLog: String(row.serialized_log),
      serializedReceipts: String(row.serialized_receipts),
      updatedAt: String(row.updated_at)
    });
    assertDigest(state.checkpointHeadDigest, "checkpointHeadDigest");
    assertDigest(state.receiptHeadDigest, "receiptHeadDigest");
    parseReceiptArray(state.serializedReceipts);
    return state;
  }

  append(input: AuditStoreAppend): PersistedAuditState {
    assertNonEmpty(input.logId, "logId");
    assertDigest(input.checkpointHeadDigest, "checkpointHeadDigest");
    assertDigest(input.receiptHeadDigest, "receiptHeadDigest");
    if (!Number.isSafeInteger(input.entryCount) || input.entryCount < 1) {
      throw new TypeError("entryCount must be a positive safe integer.");
    }
    if (!Number.isFinite(Date.parse(input.updatedAt))) throw new TypeError("updatedAt must be a valid timestamp.");
    if (!input.serializedLog.trim()) throw new TypeError("serializedLog must be non-empty.");
    parseReceiptArray(input.serializedReceipts);

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.read(input.logId);
      if (input.expected === null) {
        if (current !== null) throw new AuditStoreConflictError("Audit log already exists.");
        if (input.entryCount !== 1) throw new TypeError("Genesis must contain exactly one audit entry.");
      } else {
        if (!current || current.revision !== input.expected.revision ||
            current.entryCount !== input.expected.entryCount ||
            current.receiptHeadDigest !== input.expected.receiptHeadDigest) {
          throw new AuditStoreConflictError();
        }
        if (input.entryCount !== current.entryCount + 1) {
          throw new TypeError("An append must add exactly one audit entry.");
        }
        if (input.checkpointHeadDigest === current.checkpointHeadDigest ||
            input.receiptHeadDigest === current.receiptHeadDigest) {
          throw new TypeError("An append must advance both checkpoint and receipt heads.");
        }
      }
      const revision = (current?.revision ?? 0) + 1;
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
      `).run(input.logId, revision, input.entryCount, input.checkpointHeadDigest,
        input.receiptHeadDigest, input.serializedLog, input.serializedReceipts, input.updatedAt);
      this.#db.prepare(`
        INSERT INTO shakeflake_audit_heads
          (log_id, revision, entry_count, checkpoint_head_digest, receipt_head_digest)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(log_id) DO UPDATE SET
          revision=excluded.revision, entry_count=excluded.entry_count,
          checkpoint_head_digest=excluded.checkpoint_head_digest,
          receipt_head_digest=excluded.receipt_head_digest
      `).run(input.logId, revision, input.entryCount, input.checkpointHeadDigest, input.receiptHeadDigest);
      this.#db.exec("COMMIT");
      return this.read(input.logId)!;
    } catch (error) {
      try { this.#db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }
}
