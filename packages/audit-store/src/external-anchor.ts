import type { PersistedAuditState, SqliteRegistryAuditStore } from "./sqlite.js";

export interface ExternalAuditHead {
  readonly logId: string;
  readonly entryCount: number;
  readonly checkpointHeadDigest: string;
  readonly receiptHeadDigest: string;
}

/** Must be backed by a separately controlled service or storage domain. */
export interface ExternalAuditHeadAnchor {
  read(logId: string): Promise<ExternalAuditHead | null>;
}

export class ExternalAuditAnchorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalAuditAnchorError";
  }
}

/** Fail-closed recovery gate; cryptographic verification remains a separate step. */
export async function loadAuditStateWithExternalAnchor(
  store: SqliteRegistryAuditStore,
  logId: string,
  anchor: ExternalAuditHeadAnchor
): Promise<PersistedAuditState> {
  const state = store.read(logId);
  const external = await anchor.read(logId);
  if (!state) throw new ExternalAuditAnchorError("Local audit state is missing.");
  if (!external) throw new ExternalAuditAnchorError("Independent audit head is unavailable; refusing recovery.");
  if (external.logId !== logId || external.entryCount !== state.entryCount ||
      external.checkpointHeadDigest !== state.checkpointHeadDigest ||
      external.receiptHeadDigest !== state.receiptHeadDigest) {
    throw new ExternalAuditAnchorError("Local audit state does not match the independently retained head.");
  }
  return state;
}
