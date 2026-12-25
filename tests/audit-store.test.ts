
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditStoreConflictError, ExternalAuditAnchorError, loadAuditStateWithExternalAnchor, SqliteRegistryAuditStore } from "../packages/audit-store/src/index.js";

describe("SQLite registry audit store", () => {
  let store: SqliteRegistryAuditStore | undefined;
  afterEach(() => store?.close());

  const genesis = {
    logId: "phonetics-main",
    expected: null,
    entryCount: 1,
    checkpointHeadDigest: "a".repeat(64),
    receiptHeadDigest: "b".repeat(64),
    serializedLog: "{\"format\":\"test-log\"}",
    serializedReceipts: JSON.stringify(["receipt-1"]),
    updatedAt: "2026-12-20T00:00:00.000Z"
  };

  it("persists genesis across a database close and reopen", () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-audit-"));
    const filename = join(directory, "audit.sqlite");
    try {
      store = new SqliteRegistryAuditStore(new DatabaseSync(filename));
      const saved = store.append(genesis);
      expect(saved.revision).toBe(1);
      store.close();
      store = new SqliteRegistryAuditStore(new DatabaseSync(filename));
      expect(store!.read(genesis.logId)).toMatchObject({
        logId: genesis.logId,
        entryCount: 1,
        receiptHeadDigest: genesis.receiptHeadDigest
      });
    } finally {
      store?.close();
      store = undefined;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects stale writers and leaves the committed head unchanged", () => {
    store = new SqliteRegistryAuditStore(new DatabaseSync(":memory:"));
    const first = store.append(genesis);
    const next = {
      ...genesis,
      expected: { revision: first.revision, entryCount: 1, receiptHeadDigest: first.receiptHeadDigest },
      entryCount: 2,
      checkpointHeadDigest: "c".repeat(64),
      receiptHeadDigest: "d".repeat(64),
      serializedLog: '{"format":"test-log-2"}',
      serializedReceipts: JSON.stringify(["receipt-1", "receipt-2"])
    };
    store.append(next);
    expect(() => store!.append(next)).toThrow(AuditStoreConflictError);
    expect(store!.read(genesis.logId)).toMatchObject({
      revision: 2,
      entryCount: 2,
      receiptHeadDigest: "d".repeat(64)
    });
  });

  it("surfaces SQLite writer contention without partial append and succeeds after release", () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-audit-contention-"));
    const filename = join(directory, "audit.sqlite");
    const writer = new DatabaseSync(filename);
    try {
      store = new SqliteRegistryAuditStore(new DatabaseSync(filename));
      writer.exec("BEGIN IMMEDIATE");

      expect(() => store!.append(genesis)).toThrow(/database is locked|busy/i);
      writer.exec("ROLLBACK");

      expect(store!.append(genesis)).toMatchObject({
        revision: 1,
        entryCount: 1,
        receiptHeadDigest: genesis.receiptHeadDigest
      });
      expect(store!.read(genesis.logId)).toMatchObject({ revision: 1, entryCount: 1 });
    } finally {
      writer.close();
      store?.close();
      store = undefined;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not roll back a transaction owned by the caller", () => {
    const db = new DatabaseSync(":memory:");
    store = new SqliteRegistryAuditStore(db);
    db.exec("BEGIN");
    expect(() => store!.append(genesis)).toThrow(/within a transaction|transaction within/i);

    db.exec("CREATE TABLE caller_work (value TEXT)");
    db.prepare("INSERT INTO caller_work VALUES (?)").run("still-active");
    db.exec("COMMIT");
    expect(db.prepare("SELECT value FROM caller_work").get()).toEqual({ value: "still-active" });
    expect(store!.read(genesis.logId)).toBeNull();

    expect(store!.append(genesis)).toMatchObject({ revision: 1, entryCount: 1 });
  });

  it("rolls back both log and head rows when the second write fails", () => {
    const db = new DatabaseSync(":memory:");
    store = new SqliteRegistryAuditStore(db);
    const first = store.append(genesis);
    db.exec(`
      CREATE TRIGGER fail_head_update
      BEFORE INSERT ON shakeflake_audit_heads
      WHEN NEW.revision = 2
      BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END;
    `);
    const candidate = {
      ...genesis,
      expected: { revision: first.revision, entryCount: 1, receiptHeadDigest: first.receiptHeadDigest },
      entryCount: 2,
      checkpointHeadDigest: "c".repeat(64),
      receiptHeadDigest: "d".repeat(64),
      serializedLog: '{"format":"test-log-2"}',
      serializedReceipts: JSON.stringify(["receipt-1", "receipt-2"])
    };
    expect(() => store!.append(candidate)).toThrow(/simulated storage failure/);
    expect(store!.read(genesis.logId)).toMatchObject({
      revision: 1,
      entryCount: 1,
      checkpointHeadDigest: genesis.checkpointHeadDigest,
      receiptHeadDigest: genesis.receiptHeadDigest
    });
  });

  it("requires an independent anchor to match before recovery", async () => {
    store = new SqliteRegistryAuditStore(new DatabaseSync(":memory:"));
    const saved = store.append(genesis);
    const matching = { read: async () => ({
      logId: saved.logId, entryCount: saved.entryCount,
      checkpointHeadDigest: saved.checkpointHeadDigest, receiptHeadDigest: saved.receiptHeadDigest
    }) };
    await expect(loadAuditStateWithExternalAnchor(store, saved.logId, matching)).resolves.toMatchObject({ revision: 1 });
    await expect(loadAuditStateWithExternalAnchor(store, saved.logId, { read: async () => null }))
      .rejects.toThrow(ExternalAuditAnchorError);
    await expect(loadAuditStateWithExternalAnchor(store, saved.logId, { read: async () => ({
      logId: saved.logId, entryCount: 1,
      checkpointHeadDigest: "c".repeat(64), receiptHeadDigest: "d".repeat(64)
    }) })).rejects.toThrow(/does not match/);
  });

  it("fails closed if the local head row is missing", () => {
    const db = new DatabaseSync(":memory:");
    store = new SqliteRegistryAuditStore(db);
    store.append(genesis);
    db.prepare("DELETE FROM shakeflake_audit_heads WHERE log_id = ?").run(genesis.logId);
    expect(() => store!.read(genesis.logId)).toThrow(/disagree/);
  });
});
