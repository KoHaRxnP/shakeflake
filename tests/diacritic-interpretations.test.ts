import { describe, expect, it } from "vitest";
import { createInventoryDatabase } from "../packages/data/src/inventory/database.js";
import { INITIAL_INVENTORY } from "../packages/data/src/inventory/initial.js";
import { SOURCES } from "../packages/data/src/provenance.js";
import { createDiacriticDatabase } from "../packages/data/src/diacritics/database.js";
import type { DiacriticInterpretation } from "../packages/data/src/diacritics/types.js";

const diacriticEntry = {
  id: "ipa.diacritic.example",
  sequence: "\u0303",
  system: "ipa" as const,
  kind: "diacritic" as const,
  codePoints: [0x0303],
  provenance: { sourceIds: ["ipa-chart"], status: "unverified" as const }
};

describe("diacritic interpretation database", () => {
  const inventory = createInventoryDatabase({
    entries: [...INITIAL_INVENTORY, diacriticEntry],
    sources: SOURCES
  });
  const valid: DiacriticInterpretation = {
    id: "diacritic.example.meaning",
    inventoryEntryId: diacriticEntry.id,
    targetScope: "segment",
    operation: "marks",
    meaning: "Example source-backed description.",
    provenance: {
      sourceIds: ["ipa-chart"],
      locator: "Example locator",
      status: "partially-verified"
    }
  };

  it("stores explicit interpretations linked to diacritic inventory entries", () => {
    const db = createDiacriticDatabase({ interpretations: [valid], inventory, sources: SOURCES });
    expect(db.findByInventoryEntry(diacriticEntry.id)).toEqual([valid]);
    expect(db.getById(valid.id)).toEqual(valid);
  });

  it("allows multiple interpretations for one symbol", () => {
    const alternate = { ...valid, id: "diacritic.example.alternate", meaning: "Alternate analysis." };
    const db = createDiacriticDatabase({
      interpretations: [valid, alternate], inventory, sources: SOURCES
    });
    expect(db.findByInventoryEntry(diacriticEntry.id)).toHaveLength(2);
  });

  it("rejects non-diacritic entries, unknown sources, duplicate IDs, and empty meanings", () => {
    expect(() => createDiacriticDatabase({
      interpretations: [{ ...valid, inventoryEntryId: "ipa.p" }], inventory, sources: SOURCES
    })).toThrow(/not classified as a diacritic/);
    expect(() => createDiacriticDatabase({
      interpretations: [{ ...valid, provenance: { ...valid.provenance, sourceIds: ["missing"] } }],
      inventory, sources: SOURCES
    })).toThrow(/Unknown provenance source/);
    expect(() => createDiacriticDatabase({
      interpretations: [valid, valid], inventory, sources: SOURCES
    })).toThrow(/Duplicate diacritic interpretation id/);
    expect(() => createDiacriticDatabase({
      interpretations: [{ ...valid, meaning: " " }], inventory, sources: SOURCES
    })).toThrow(/empty meaning/);
  });

  it("requires a locator for verified interpretations", () => {
    expect(() => createDiacriticDatabase({
      interpretations: [{
        ...valid, provenance: { sourceIds: ["ipa-chart"], status: "verified" }
      }], inventory, sources: SOURCES
    })).toThrow(/requires a source locator/);
  });
});
