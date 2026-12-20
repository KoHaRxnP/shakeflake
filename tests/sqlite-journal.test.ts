import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SqliteExternalAuditAppendJournal, SqliteRegistryAuditStore,
  commitExternalAnchoredAppend, resumeExternalAuditAppend,
  type ExternalAuditHead, type PendingExternalAuditAppend
} from "../packages/audit-store/src/index.js";

function genesisCandidate(): PendingExternalAuditAppend {
  const head: ExternalAuditHead = {
    logId: "ipa-main", entryCount: 1,
    checkpointHeadDigest: "a".repeat(64), receiptHeadDigest: "b".repeat(64)
  };
  return {
    operationId: "genesis-1", expected: null, replacement: head,
    state: {
      ...head, revision: 1, serializedLog: '{"entry":1}',
      serializedReceipts: JSON.stringify(["receipt-1"]),
      updatedAt: "2026-12-20T00:00:00.000Z"
    }
  };
}

function memoryAnchor(initial: ExternalAuditHead | null = null) {
  let head = initial;
  return {
    read: async () => head,
    compareAndSwap: async (_logId: string, expected: ExternalAuditHead | null, replacement: ExternalAuditHead) => {
      const equal = (a: ExternalAuditHead | null, b: ExternalAuditHead | null) =>
        a === null ? b === null : b !== null && a.logId === b.logId &&
          a.entryCount === b.entryCount && a.checkpointHeadDigest === b.checkpointHeadDigest &&
          a.receiptHeadDigest === b.receiptHeadDigest;
      if (!equal(head, expected)) return false;
      head = replacement;
      return true;
    },
    current: () => head
  };
}

describe("SQLite external append journal", () => {
  let store: SqliteRegistryAuditStore | undefined;
  afterEach(() => {
    store?.close();
    store = undefined;
  });

  it("stages and commits the candidate atomically with the local head", async () => {
    const db = new DatabaseSync(":memory:");
    store = new SqliteRegistryAuditStore(db);
    const journal = new SqliteExternalAuditAppendJournal(db);
    const candidate = genesisCandidate();
    const anchor = memoryAnchor();
    await commitExternalAnchoredAppend(journal, anchor, candidate);
    expect(store.read(candidate.state.logId)).toMatchObject({
      revision: 1, entryCount: 1,
      checkpointHeadDigest: candidate.replacement.checkpointHeadDigest,
      receiptHeadDigest: candidate.replacement.receiptHeadDigest
    });
    await expect(journal.getPending(candidate.state.logId)).resolves.toBeNull();
    await expect(journal.commit(candidate.operationId)).resolves.toBeUndefined();
  });

  it("recovers a staged operation after closing and reopening SQLite", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-journal-"));
    const filename = join(directory, "audit.sqlite");
    const candidate = genesisCandidate();
    const anchor = memoryAnchor();
    try {
      let db = new DatabaseSync(filename);
      store = new SqliteRegistryAuditStore(db);
      let journal = new SqliteExternalAuditAppendJournal(db);
      await journal.stage(candidate);
      await anchor.compareAndSwap(candidate.replacement.logId, null, candidate.replacement);
      store.close();
      store = undefined;

      db = new DatabaseSync(filename);
      store = new SqliteRegistryAuditStore(db);
      journal = new SqliteExternalAuditAppendJournal(db);
      await expect(resumeExternalAuditAppend(journal, anchor, candidate.state.logId))
        .resolves.toBe("finalized");
      expect(store.read(candidate.state.logId)).toMatchObject({
        revision: 1, entryCount: 1,
        receiptHeadDigest: candidate.replacement.receiptHeadDigest
      });
    } finally {
      store?.close();
      store = undefined;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a second candidate while another operation is pending", async () => {
    const db = new DatabaseSync(":memory:");
    store = new SqliteRegistryAuditStore(db);
    const journal = new SqliteExternalAuditAppendJournal(db);
    const first = genesisCandidate();
    await journal.stage(first);
    const conflicting = {
      ...first,
      operationId: "different-operation",
      state: { ...first.state, serializedLog: '{"entry":"different"}' }
    };
    await expect(journal.stage(conflicting)).rejects.toThrow(/already pending/);
    await expect(journal.getPending(first.state.logId)).resolves.toMatchObject({
      operationId: first.operationId,
      state: first.state
    });
  });

  it("retains the pending row when the active local predecessor changes", async () => {
    const db = new DatabaseSync(":memory:");
    store = new SqliteRegistryAuditStore(db);
    const journal = new SqliteExternalAuditAppendJournal(db);
    const candidate = genesisCandidate();
    await journal.stage(candidate);
    // Simulate an out-of-band local writer after staging.
    store.append({
      logId: candidate.state.logId, expected: null, entryCount: 1,
      checkpointHeadDigest: "c".repeat(64), receiptHeadDigest: "d".repeat(64),
      serializedLog: '{"other":true}', serializedReceipts: '["other-receipt"]',
      updatedAt: "2026-12-20T00:00:00.000Z"
    });
    await expect(journal.commit(candidate.operationId)).rejects.toThrow(/changed after staging/);
    await expect(journal.getPending(candidate.state.logId)).resolves.toMatchObject({
      operationId: candidate.operationId
    });
  });
  it("treats semantically identical candidates as idempotent regardless of property order", async () => {
    const db = new DatabaseSync(":memory:");
    store = new SqliteRegistryAuditStore(db);
    const journal = new SqliteExternalAuditAppendJournal(db);
    const first = genesisCandidate();
    await journal.stage(first);
    const reordered: PendingExternalAuditAppend = {
      state: {
        updatedAt: first.state.updatedAt,
        serializedReceipts: first.state.serializedReceipts,
        serializedLog: first.state.serializedLog,
        receiptHeadDigest: first.state.receiptHeadDigest,
        checkpointHeadDigest: first.state.checkpointHeadDigest,
        entryCount: first.state.entryCount,
        revision: first.state.revision,
        logId: first.state.logId
      },
      replacement: {
        receiptHeadDigest: first.replacement.receiptHeadDigest,
        checkpointHeadDigest: first.replacement.checkpointHeadDigest,
        entryCount: first.replacement.entryCount,
        logId: first.replacement.logId
      },
      expected: null,
      operationId: first.operationId
    };
    const anchor = memoryAnchor(first.replacement);
    await expect(commitExternalAnchoredAppend(journal, anchor, reordered)).resolves.toBeUndefined();
    expect(store.read(first.state.logId)).toMatchObject({ revision: 1, entryCount: 1 });
  });

});
