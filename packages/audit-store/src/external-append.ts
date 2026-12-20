import type { PersistedAuditState } from "./sqlite.js";
import type { ExternalAuditHead, ExternalAuditHeadAnchor } from "./external-anchor.js";

export interface ExternalAuditHeadCas extends ExternalAuditHeadAnchor {
  compareAndSwap(
    logId: string,
    expected: ExternalAuditHead | null,
    replacement: ExternalAuditHead
  ): Promise<boolean>;
}

export interface PendingExternalAuditAppend {
  readonly operationId: string;
  readonly expected: ExternalAuditHead | null;
  readonly replacement: ExternalAuditHead;
  readonly state: PersistedAuditState;
}

/**
 * A durable journal implementation must atomically persist the complete candidate
 * before returning from stage(), and make commit() idempotent.
 */
export interface ExternalAuditAppendJournal {
  stage(candidate: PendingExternalAuditAppend): Promise<void>;
  getPending(logId: string): Promise<PendingExternalAuditAppend | null>;
  commit(operationId: string): Promise<void>;
}

export class ExternalAuditAppendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalAuditAppendError";
  }
}

function sameHead(a: ExternalAuditHead | null, b: ExternalAuditHead | null): boolean {
  return a === null ? b === null : b !== null &&
    a.logId === b.logId && a.entryCount === b.entryCount &&
    a.checkpointHeadDigest === b.checkpointHeadDigest &&
    a.receiptHeadDigest === b.receiptHeadDigest;
}

function sameCandidate(a: PendingExternalAuditAppend, b: PendingExternalAuditAppend): boolean {
  const sameState = a.state.logId === b.state.logId &&
    a.state.revision === b.state.revision &&
    a.state.entryCount === b.state.entryCount &&
    a.state.checkpointHeadDigest === b.state.checkpointHeadDigest &&
    a.state.receiptHeadDigest === b.state.receiptHeadDigest &&
    a.state.serializedLog === b.state.serializedLog &&
    a.state.serializedReceipts === b.state.serializedReceipts &&
    a.state.updatedAt === b.state.updatedAt;
  return a.operationId === b.operationId &&
    sameHead(a.expected, b.expected) &&
    sameHead(a.replacement, b.replacement) && sameState;
}

function validateCandidate(candidate: PendingExternalAuditAppend): void {
  const { state, replacement, expected } = candidate;
  if (!candidate.operationId.trim()) throw new TypeError("operationId must be non-empty.");
  if (state.logId !== replacement.logId || state.entryCount !== replacement.entryCount ||
      state.checkpointHeadDigest !== replacement.checkpointHeadDigest ||
      state.receiptHeadDigest !== replacement.receiptHeadDigest) {
    throw new TypeError("Candidate state and replacement external head must describe the same audit head.");
  }
  if (expected && (expected.logId !== replacement.logId ||
      replacement.entryCount !== expected.entryCount + 1 ||
      replacement.checkpointHeadDigest === expected.checkpointHeadDigest ||
      replacement.receiptHeadDigest === expected.receiptHeadDigest)) {
    throw new TypeError("Append must preserve log identity, advance entry count, and advance both signed heads.");
  }
  if (!expected && replacement.entryCount !== 1) {
    throw new TypeError("Genesis must have entryCount 1.");
  }
}

/**
 * Stage locally first, advance the independent anchor with CAS, then finalize
 * the staged local state. A crash at any boundary leaves enough durable intent
 * for resumeExternalAuditAppend() to decide safely whether to retry or finalize.
 */
export async function commitExternalAnchoredAppend(
  journal: ExternalAuditAppendJournal,
  anchor: ExternalAuditHeadCas,
  candidate: PendingExternalAuditAppend
): Promise<void> {
  validateCandidate(candidate);
  const pending = await journal.getPending(candidate.replacement.logId);
  if (pending && !sameCandidate(pending, candidate)) {
    throw new ExternalAuditAppendError("A different append is already pending for this log; resume or reconcile it first.");
  }
  await journal.stage(candidate);
  const current = await anchor.read(candidate.replacement.logId);
  if (sameHead(current, candidate.replacement)) {
    await journal.commit(candidate.operationId);
    return;
  }
  if (!sameHead(current, candidate.expected)) {
    throw new ExternalAuditAppendError("External head changed; staged append requires operator review.");
  }
  const advanced = await anchor.compareAndSwap(
    candidate.replacement.logId, candidate.expected, candidate.replacement
  );
  if (!advanced) throw new ExternalAuditAppendError("External head CAS failed; staged append remains pending.");
  await journal.commit(candidate.operationId);
}

/**
 * Resume the sole pending operation after a crash. If the external head is still
 * old, retry CAS. If it is already new, finalize locally. Any third state fails
 * closed and requires reconciliation; no signed data is rewritten.
 */
export async function resumeExternalAuditAppend(
  journal: ExternalAuditAppendJournal,
  anchor: ExternalAuditHeadCas,
  logId: string
): Promise<"nothing-pending" | "finalized" | "anchor-advanced"> {
  const pending = await journal.getPending(logId);
  if (!pending) return "nothing-pending";
  validateCandidate(pending);
  const current = await anchor.read(logId);
  if (sameHead(current, pending.replacement)) {
    await journal.commit(pending.operationId);
    return "finalized";
  }
  if (!sameHead(current, pending.expected)) {
    throw new ExternalAuditAppendError("External head matches neither side of the pending append.");
  }
  const advanced = await anchor.compareAndSwap(logId, pending.expected, pending.replacement);
  if (!advanced) throw new ExternalAuditAppendError("External head CAS failed during append recovery.");
  await journal.commit(pending.operationId);
  return "anchor-advanced";
}
