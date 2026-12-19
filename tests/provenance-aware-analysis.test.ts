import { describe, expect, it } from "vitest";
import { parse } from "../packages/parser/src/index.js";
import { createInventoryDatabase } from "../packages/data/src/inventory/database.js";
import { createPhoneticAnnotationDatabase } from "../packages/data/src/phonetics/database.js";
import { INITIAL_INVENTORY } from "../packages/data/src/inventory/initial.js";
import { SOURCES } from "../packages/data/src/provenance.js";
import { resolveInventoryMatchesDetailed } from "../packages/analyzer/src/index.js";

describe("provenance-aware inventory analysis", () => {
  const entry = INITIAL_INVENTORY[0]!;

  it("keeps inventory provenance separate from absent annotations", () => {
    const inventory = createInventoryDatabase({ entries: [entry], sources: SOURCES });
    const [match] = resolveInventoryMatchesDetailed(parse(entry.sequence), inventory);
    expect(match?.status).toBe("resolved");
    expect(match?.candidates[0]).toMatchObject({
      entry: { id: entry.id },
      inventoryProvenance: entry.provenance,
      phoneticAnnotations: [],
      annotationState: "unavailable"
    });
  });

  it("reports an explicitly supplied but empty annotation database as not-recorded", () => {
    const inventory = createInventoryDatabase({ entries: [entry], sources: SOURCES });
    const annotations = createPhoneticAnnotationDatabase({
      annotations: [],
      inventory,
      sources: SOURCES
    });
    const [match] = resolveInventoryMatchesDetailed(parse(entry.sequence), inventory, annotations);
    expect(match?.candidates[0]?.annotationState).toBe("not-recorded");
  });

  it("attaches source-backed annotation records without changing inventory resolution", () => {
    const inventory = createInventoryDatabase({ entries: [entry], sources: SOURCES });
    const annotation = {
      id: "test.annotation",
      inventoryEntryId: entry.id,
      description: { class: "other" as const, note: "Test fixture only" },
      provenance: {
        sourceIds: ["project"],
        status: "unverified" as const,
        note: "Synthetic test fixture; not an authoritative phonetic claim."
      }
    };
    const sources = [...SOURCES, {
      id: "project",
      title: "Shakeflake test fixture",
      url: "https://github.com/KoHaRxnP/shakeflake",
      kind: "project" as const
    }];
    const annotations = createPhoneticAnnotationDatabase({
      annotations: [annotation],
      inventory,
      sources
    });
    const [match] = resolveInventoryMatchesDetailed(parse(entry.sequence), inventory, annotations);
    expect(match?.status).toBe("resolved");
    expect(match?.candidates[0]).toMatchObject({
      annotationState: "recorded",
      phoneticAnnotations: [annotation]
    });
    expect(match?.candidates[0]?.inventoryProvenance).toEqual(entry.provenance);
  });

  it("retains ambiguity and annotates candidates independently", () => {
    const second = { ...entry, id: "test.second", system: "shared" as const };
    const inventory = createInventoryDatabase({ entries: [entry, second], sources: SOURCES });
    const annotations = createPhoneticAnnotationDatabase({
      annotations: [],
      inventory,
      sources: SOURCES
    });
    const [match] = resolveInventoryMatchesDetailed(parse(entry.sequence), inventory, annotations);
    expect(match?.status).toBe("ambiguous");
    expect(match?.candidates.map(candidate => candidate.entry.id)).toEqual([entry.id, second.id]);
    expect(match?.candidates.every(candidate => candidate.annotationState === "not-recorded")).toBe(true);
  });
});
