import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExternalAuditHeadCasConformance } from "./helpers/external-audit-head-cas-conformance.js";
import {
  SqliteExternalAuditAppendJournal, SqliteExternalAuditHeadCas,
  SqliteRegistryAuditStore, commitExternalAnchoredAppend,
  resumeExternalAuditAppend, loadAuditStateWithExternalAnchor,
  type ExternalAuditHead, type PendingExternalAuditAppend
} from "../packages/audit-store/src/index.js";

function candidate(): PendingExternalAuditAppend {
  const replacement: ExternalAuditHead = {
    logId: "integration-log", entryCount: 1,
    checkpointHeadDigest: "1".repeat(64), receiptHeadDigest: "2".repeat(64)
  };
  return {
    operationId: "integration-genesis",
    expected: null,
    replacement,
    state: {
      ...replacement, revision: 1, serializedLog: '{"entries":[1]}',
      serializedReceipts: JSON.stringify(["receipt-1"]),
      updatedAt: "2026-12-20T00:00:00.000Z"
    }
  };
}

describe("SQLite external anchor CAS integration", () => {
  let localDb: DatabaseSync | undefined;
  let anchorDb: DatabaseSync | undefined;
  let store: SqliteRegistryAuditStore | undefined;

  afterEach(() => {
    if (store) {
      store.close();
      store = undefined;
      localDb = undefined;
    } else if (localDb) {
      localDb.close();
      localDb = undefined;
    }
    if (anchorDb) { anchorDb.close(); anchorDb = undefined; }
  });

  it("coordinates local journal and independent SQLite anchor through the append protocol", async () => {
    localDb = new DatabaseSync(":memory:");
    anchorDb = new DatabaseSync(":memory:");
    store = new SqliteRegistryAuditStore(localDb);
    const journal = new SqliteExternalAuditAppendJournal(localDb);
    const anchor = new SqliteExternalAuditHeadCas(anchorDb);
    const next = candidate();

    await commitExternalAnchoredAppend(journal, anchor, next);

    await expect(anchor.read(next.state.logId)).resolves.toEqual(next.replacement);
    expect(store.read(next.state.logId)).toMatchObject({
      revision: 1, entryCount: 1,
      checkpointHeadDigest: next.replacement.checkpointHeadDigest,
      receiptHeadDigest: next.replacement.receiptHeadDigest
    });
    await expect(loadAuditStateWithExternalAnchor(store, next.state.logId, anchor))
      .resolves.toMatchObject({ revision: 1, entryCount: 1 });
  });

  it("allows only one concurrent compare-and-swap from a shared predecessor", async () => {
    anchorDb = new DatabaseSync(":memory:");
    const anchor = new SqliteExternalAuditHeadCas(anchorDb);
    const first = candidate().replacement;
    const second: ExternalAuditHead = {
      ...first, checkpointHeadDigest: "3".repeat(64), receiptHeadDigest: "4".repeat(64)
    };
    const outcomes = await Promise.all([
      anchor.compareAndSwap(first.logId, null, first),
      anchor.compareAndSwap(second.logId, null, second)
    ]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(await anchor.read(first.logId)).toEqual(
      outcomes[0] ? first : second
    );
  });

  it("retains the independently anchored head across adapter reopen", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-anchor-"));
    const filename = join(directory, "anchor.sqlite");
    const next = candidate().replacement;
    try {
      anchorDb = new DatabaseSync(filename);
      let anchor = new SqliteExternalAuditHeadCas(anchorDb);
      await expect(anchor.compareAndSwap(next.logId, null, next)).resolves.toBe(true);
      anchorDb.close();
      anchorDb = undefined;

      anchorDb = new DatabaseSync(filename);
      anchor = new SqliteExternalAuditHeadCas(anchorDb);
      await expect(anchor.read(next.logId)).resolves.toEqual(next);
    } finally {
      if (anchorDb) { anchorDb.close(); anchorDb = undefined; }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails closed when the independent anchor is absent or divergent", async () => {
    localDb = new DatabaseSync(":memory:");
    anchorDb = new DatabaseSync(":memory:");
    store = new SqliteRegistryAuditStore(localDb);
    const next = candidate();
    store.append({
      logId: next.state.logId, expected: null, entryCount: 1,
      checkpointHeadDigest: next.replacement.checkpointHeadDigest,
      receiptHeadDigest: next.replacement.receiptHeadDigest,
      serializedLog: next.state.serializedLog,
      serializedReceipts: next.state.serializedReceipts,
      updatedAt: next.state.updatedAt
    });
    const anchor = new SqliteExternalAuditHeadCas(anchorDb);
    await expect(loadAuditStateWithExternalAnchor(store, next.state.logId, anchor))
      .rejects.toThrow(/unavailable/);
    const wrong = { ...next.replacement, checkpointHeadDigest: "f".repeat(64) };
    await anchor.compareAndSwap(wrong.logId, null, wrong);
    await expect(loadAuditStateWithExternalAnchor(store, next.state.logId, anchor))
      .rejects.toThrow(/does not match/);
  });
});


runExternalAuditHeadCasConformance("SqliteExternalAuditHeadCas", () => {
  const db = new DatabaseSync(":memory:");
  return {
    anchor: new SqliteExternalAuditHeadCas(db),
    close: () => db.close()
  };
});
