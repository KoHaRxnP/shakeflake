import { describe, expect, it } from "vitest";
import {
  INITIAL_INVENTORY,
  SOURCES,
  createContentReview,
  createInventoryDatabase,
  createSourceSnapshotEvidence
} from "../packages/data/src/index.js";

describe("inventory source evidence integration", () => {
  it("attaches immutable source snapshots and record reviews to inventory records", async () => {
    const entry = INITIAL_INVENTORY[0]!;
    const bytes = new TextEncoder().encode("authoritative source fixture");
    const snapshot = await createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes,
      retrievedAt: "2026-12-19T10:00:00Z"
    });
    const review = createContentReview({
      sourceId: SOURCES[0]!.id,
      recordId: entry.id,
      locator: "Fixture locator",
      status: "supported",
      method: "manual comparison",
      reviewer: "test reviewer",
      reviewedAt: "2026-12-19T10:01:00Z"
    });
    const database = createInventoryDatabase({
      entries: [entry],
      sources: SOURCES,
      sourceSnapshots: [snapshot],
      contentReviews: [review]
    });

    expect(database.sourceSnapshots).toHaveLength(1);
    expect(database.contentReviews).toHaveLength(1);
    expect(database.getSourceSnapshots(SOURCES[0]!.id)).toEqual([snapshot]);
    expect(database.getContentReviews(entry.id)).toEqual([review]);
    expect(Object.isFrozen(database.sourceSnapshots)).toBe(true);
    expect(Object.isFrozen(database.contentReviews[0])).toBe(true);
    expect(database.getContentReviews("missing")).toEqual([]);
  });

  it("rejects evidence that does not match the registered source or inventory", async () => {
    const entry = INITIAL_INVENTORY[0]!;
    const snapshot = await createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes: new Uint8Array([1, 2, 3])
    });
    const review = createContentReview({
      sourceId: SOURCES[0]!.id,
      recordId: entry.id,
      locator: "Fixture locator",
      status: "not-reviewed",
      method: null,
      reviewer: null,
      reviewedAt: null
    });

    expect(() => createInventoryDatabase({
      entries: [entry],
      sources: SOURCES,
      sourceSnapshots: [{ ...snapshot, sourceUrl: "https://example.invalid/other" }]
    })).toThrow(/URL conflicts/);

    expect(() => createInventoryDatabase({
      entries: [entry],
      sources: SOURCES,
      contentReviews: [{ ...review, recordId: "missing.record" }]
    })).toThrow(/unknown inventory record/);

    expect(() => createInventoryDatabase({
      entries: [entry],
      sources: SOURCES,
      contentReviews: [{ ...review, sourceId: "missing-source" }]
    })).toThrow(/unknown source/);
  });

  it("does not allow a claimed integrity status to contradict the digests", async () => {
    const snapshot = await createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes: new Uint8Array([1, 2, 3]),
      expectedSha256: "0".repeat(64)
    });
    expect(() => createInventoryDatabase({
      entries: [INITIAL_INVENTORY[0]!],
      sources: SOURCES,
      sourceSnapshots: [{ ...snapshot, integrityStatus: "matched" }]
    })).toThrow(/inconsistent/);
  });
});
