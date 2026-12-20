import { describe, expect, it } from "vitest";
import {
  commitExternalAnchoredAppend, ExternalAuditAppendError, resumeExternalAuditAppend,
  type ExternalAuditAppendJournal, type ExternalAuditHead, type PendingExternalAuditAppend
} from "../packages/audit-store/src/index.js";

function fixture() {
  const oldHead: ExternalAuditHead = {
    logId: "phonetics-main", entryCount: 1,
    checkpointHeadDigest: "a".repeat(64), receiptHeadDigest: "b".repeat(64)
  };
  const nextHead: ExternalAuditHead = {
    logId: oldHead.logId, entryCount: 2,
    checkpointHeadDigest: "c".repeat(64), receiptHeadDigest: "d".repeat(64)
  };
  const candidate: PendingExternalAuditAppend = {
    operationId: "append-2", expected: oldHead, replacement: nextHead,
    state: {
      ...nextHead, revision: 2, serializedLog: '{"log":2}',
      serializedReceipts: '["r1","r2"]', updatedAt: "2026-12-20T00:00:00.000Z"
    }
  };
  let external: ExternalAuditHead | null = oldHead;
  let pending: PendingExternalAuditAppend | null = null;
  let committed = false;
  const journal: ExternalAuditAppendJournal = {
    stage: async value => { pending = value; },
    getPending: async () => pending,
    commit: async id => { if (pending?.operationId !== id) throw new Error("unknown operation"); committed = true; pending = null; }
  };
  const anchor = {
    read: async () => external,
    compareAndSwap: async (_id: string, expected: ExternalAuditHead | null, replacement: ExternalAuditHead) => {
      const same = (a: ExternalAuditHead | null, b: ExternalAuditHead | null) =>
        a === null ? b === null : b !== null && a.entryCount === b.entryCount &&
          a.receiptHeadDigest === b.receiptHeadDigest && a.checkpointHeadDigest === b.checkpointHeadDigest;
      if (!same(external, expected)) return false;
      external = replacement;
      return true;
    }
  };
  return { oldHead, nextHead, candidate, journal, anchor, getExternal: () => external, isCommitted: () => committed };
}

describe("crash-resumable external audit append", () => {
  it("stages, advances the independent CAS anchor, then finalizes", async () => {
    const f = fixture();
    await commitExternalAnchoredAppend(f.journal, f.anchor, f.candidate);
    expect(f.getExternal()).toEqual(f.nextHead);
    expect(f.isCommitted()).toBe(true);
  });

  it("resumes after a crash after external anchor advancement", async () => {
    const f = fixture();
    await f.journal.stage(f.candidate);
    await f.anchor.compareAndSwap(f.candidate.replacement.logId, f.oldHead, f.nextHead);
    await expect(resumeExternalAuditAppend(f.journal, f.anchor, f.oldHead.logId)).resolves.toBe("finalized");
    expect(f.isCommitted()).toBe(true);
  });

  it("resumes by advancing the anchor when only the local stage was durable", async () => {
    const f = fixture();
    await f.journal.stage(f.candidate);
    await expect(resumeExternalAuditAppend(f.journal, f.anchor, f.oldHead.logId)).resolves.toBe("anchor-advanced");
    expect(f.getExternal()).toEqual(f.nextHead);
    expect(f.isCommitted()).toBe(true);
  });

  it("fails closed when external state is neither predecessor nor candidate", async () => {
    const f = fixture();
    await f.journal.stage(f.candidate);
    const divergent = { ...f.nextHead, entryCount: 3 };
    const anchor = { read: async () => divergent, compareAndSwap: f.anchor.compareAndSwap };
    await expect(resumeExternalAuditAppend(f.journal, anchor, f.oldHead.logId))
      .rejects.toThrow(ExternalAuditAppendError);
    expect(f.isCommitted()).toBe(false);
  });
});
