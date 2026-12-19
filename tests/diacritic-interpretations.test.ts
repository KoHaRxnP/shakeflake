import { describe, expect, it } from "vitest";
import { createInventoryDatabase } from "../packages/data/src/inventory/database.js";
import { INITIAL_INVENTORY } from "../packages/data/src/inventory/initial.js";
import { SOURCES } from "../packages/data/src/provenance.js";
import {
  createDiacriticApplicationDatabase,
  createDiacriticDatabase
} from "../packages/data/src/diacritics/database.js";
import type {
  DiacriticAttachment,
  DiacriticInterpretation
} from "../packages/data/src/diacritics/types.js";

const mark = {
  id: "ipa.diacritic.example",
  sequence: "\u0303",
  system: "ipa" as const,
  kind: "diacritic" as const,
  codePoints: [0x0303],
  provenance: { sourceIds: ["ipa-chart"], status: "unverified" as const }
};
const inventory = createInventoryDatabase({ entries: [...INITIAL_INVENTORY, mark], sources: SOURCES });
const interpretation: DiacriticInterpretation = {
  id: "diacritic.example.meaning",
  inventoryEntryId: mark.id,
  targetScope: "segment",
  operation: "marks",
  meaning: "Curated descriptive claim.",
  provenance: { sourceIds: ["ipa-chart"], locator: "Example locator", status: "partially-verified" }
};
const interpretations = createDiacriticDatabase({
  interpretations: [interpretation], inventory, sources: SOURCES
});

describe("diacritic interpretation database", () => {
  it("indexes explicit interpretations and permits alternate analyses", () => {
    const alternate = { ...interpretation, id: "diacritic.example.alternate", meaning: "Alternate analysis." };
    const db = createDiacriticDatabase({
      interpretations: [interpretation, alternate], inventory, sources: SOURCES
    });
    expect(db.findByInventoryEntry(mark.id)).toHaveLength(2);
  });

  it("rejects non-diacritic entries, unknown sources, duplicate IDs, and empty meanings", () => {
    expect(() => createDiacriticDatabase({
      interpretations: [{ ...interpretation, inventoryEntryId: "ipa.p" }], inventory, sources: SOURCES
    })).toThrow(/not classified as a diacritic/);
    expect(() => createDiacriticDatabase({
      interpretations: [{ ...interpretation, provenance: { ...interpretation.provenance, sourceIds: ["missing"] } }],
      inventory, sources: SOURCES
    })).toThrow(/Unknown provenance source/);
    expect(() => createDiacriticDatabase({
      interpretations: [interpretation, interpretation], inventory, sources: SOURCES
    })).toThrow(/Duplicate diacritic interpretation id/);
    expect(() => createDiacriticDatabase({
      interpretations: [{ ...interpretation, meaning: " " }], inventory, sources: SOURCES
    })).toThrow(/empty meaning/);
  });
});

describe("diacritic application and composition metadata", () => {
  const first: DiacriticAttachment = {
    id: "attachment.first", segmentIndex: 0, inventoryEntryId: mark.id,
    interpretationId: interpretation.id, order: 1
  };
  const second: DiacriticAttachment = {
    id: "attachment.second", segmentIndex: 0, inventoryEntryId: mark.id,
    interpretationId: interpretation.id, order: 0
  };

  it("retains attachment order for each segment", () => {
    const db = createDiacriticApplicationDatabase({
      attachments: [first, second], segmentCount: 1, inventory, interpretations, sources: SOURCES
    });
    expect(db.findBySegment(0).map(item => item.id)).toEqual(["attachment.second", "attachment.first"]);
  });

  it("validates segment bounds, inventory/interpretation links, and unique order", () => {
    expect(() => createDiacriticApplicationDatabase({
      attachments: [{ ...first, segmentIndex: 1 }], segmentCount: 1,
      inventory, interpretations, sources: SOURCES
    })).toThrow(/Invalid segment index/);
    expect(() => createDiacriticApplicationDatabase({
      attachments: [{ ...first, interpretationId: "missing" }], segmentCount: 1,
      inventory, interpretations, sources: SOURCES
    })).toThrow(/Unknown diacritic interpretation/);
    expect(() => createDiacriticApplicationDatabase({
      attachments: [first, { ...second, order: first.order }], segmentCount: 1,
      inventory, interpretations, sources: SOURCES
    })).toThrow(/Duplicate diacritic source order/);
  });

  it("queries symmetric constraints in either order but preserves directional ordering", () => {
    const alternate = { ...interpretation, id: "diacritic.example.alternate" };
    const pairInterpretations = createDiacriticDatabase({
      interpretations: [interpretation, alternate], inventory, sources: SOURCES
    });
    const symmetric = {
      id: "constraint.symmetric",
      leftInterpretationId: interpretation.id,
      rightInterpretationId: alternate.id,
      relation: "may-co-occur" as const,
      provenance: { sourceIds: ["ipa-chart"], locator: "Example locator", status: "partially-verified" as const }
    };
    const directional = {
      id: "constraint.directional",
      leftInterpretationId: interpretation.id,
      rightInterpretationId: alternate.id,
      relation: "left-before-right" as const,
      provenance: { sourceIds: ["ipa-chart"], locator: "Example locator", status: "partially-verified" as const }
    };
    const db = createDiacriticApplicationDatabase({
      attachments: [], constraints: [symmetric, directional], segmentCount: 0,
      inventory, interpretations: pairInterpretations, sources: SOURCES
    });
    expect(db.getConstraintsFor(alternate.id, interpretation.id)).toEqual([symmetric]);
    expect(db.getConstraintsFor(interpretation.id, alternate.id)).toEqual([symmetric, directional]);
  });

  it("stores explicit composition constraints without applying them", () => {
    const constraint = {
      id: "constraint.example", leftInterpretationId: interpretation.id,
      rightInterpretationId: interpretation.id, relation: "may-co-occur" as const,
      provenance: { sourceIds: ["ipa-chart"], locator: "Example locator", status: "partially-verified" as const }
    };
    const db = createDiacriticApplicationDatabase({
      attachments: [first], constraints: [constraint], segmentCount: 1,
      inventory, interpretations, sources: SOURCES
    });
    expect(db.getConstraintsFor(interpretation.id, interpretation.id)).toEqual([constraint]);
  });
});
