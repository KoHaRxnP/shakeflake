import { describe, expect, it } from "vitest";
import { createInventoryDatabase } from "../packages/data/src/inventory/database.js";
import { INITIAL_INVENTORY } from "../packages/data/src/inventory/initial.js";
import { SOURCES } from "../packages/data/src/provenance.js";
import { createPhoneticAnnotationDatabase } from "../packages/data/src/phonetics/database.js";
import type { PhoneticAnnotation } from "../packages/data/src/phonetics/types.js";

describe("phonetic annotation database", () => {
  const inventory = createInventoryDatabase({ entries: INITIAL_INVENTORY, sources: SOURCES });
  const valid: PhoneticAnnotation = {
    id: "annotation.example",
    inventoryEntryId: "ipa.p",
    description: { class: "consonant", place: "bilabial", manner: "plosive" },
    provenance: {
      sourceIds: ["ipa-chart"],
      locator: "Pulmonic consonants chart",
      status: "partially-verified"
    }
  };

  it("stores only explicitly supplied features and links them to inventory entries", () => {
    const db = createPhoneticAnnotationDatabase({ annotations: [valid], inventory, sources: SOURCES });
    expect(db.findByInventoryEntry("ipa.p")).toEqual([valid]);
    expect(db.getById("annotation.example")?.description).toEqual({
      class: "consonant", place: "bilabial", manner: "plosive"
    });
  });

  it("allows incomplete descriptions without inventing missing values", () => {
    const incomplete: PhoneticAnnotation = {
      ...valid,
      id: "annotation.incomplete",
      description: { class: "vowel" }
    };
    const db = createPhoneticAnnotationDatabase({ annotations: [incomplete], inventory, sources: SOURCES });
    expect(db.getById("annotation.incomplete")?.description).toEqual({ class: "vowel" });
  });

  it("rejects unknown entries, duplicate IDs, and unknown sources", () => {
    expect(() => createPhoneticAnnotationDatabase({
      annotations: [{ ...valid, inventoryEntryId: "ipa.missing" }], inventory, sources: SOURCES
    })).toThrow(/Unknown inventory entry/);
    expect(() => createPhoneticAnnotationDatabase({
      annotations: [valid, valid], inventory, sources: SOURCES
    })).toThrow(/Duplicate phonetic annotation id/);
    expect(() => createPhoneticAnnotationDatabase({
      annotations: [{
        ...valid, provenance: { ...valid.provenance, sourceIds: ["missing"] }
      }], inventory, sources: SOURCES
    })).toThrow(/Unknown provenance source/);
  });

  it("requires a precise locator for verified annotations", () => {
    expect(() => createPhoneticAnnotationDatabase({
      annotations: [{
        ...valid, provenance: { sourceIds: ["ipa-chart"], status: "verified" }
      }], inventory, sources: SOURCES
    })).toThrow(/requires a source locator/);
  });
});
