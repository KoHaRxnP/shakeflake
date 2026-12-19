import { describe, expect, it } from "vitest";
import { parse } from "../packages/parser/src/index.js";
import { resolveInventoryMatchesEnriched } from "../packages/analyzer/src/index.js";
import { createInventoryDatabase } from "../packages/data/src/inventory/database.js";
import { createUnicodeDatabase, parseUnicodeDataRecord } from "../packages/data/src/unicode/index.js";
import { createDiacriticDatabase } from "../packages/data/src/diacritics/database.js";
import { INITIAL_INVENTORY } from "../packages/data/src/inventory/initial.js";
import { SOURCES } from "../packages/data/src/provenance.js";

describe("enriched inventory analysis", () => {
  it("joins Unicode records literally and keeps Unicode status separate", () => {
    const p = INITIAL_INVENTORY.find(entry => entry.sequence === "p")!;
    const unicode = createUnicodeDatabase({
      records: [parseUnicodeDataRecord("0070;LATIN SMALL LETTER P;Ll;0;L;;;;;N;;;;;")],
      unicodeVersion: "16.0.0",
      sourceUrl: "fixture"
    });
    const inventory = createInventoryDatabase({
      entries: [p], sources: SOURCES, unicodeDatabase: unicode
    });
    const [match] = resolveInventoryMatchesEnriched(parse("p"), inventory);
    expect(match?.candidates[0]).toMatchObject({
      entry: { id: p.id },
      unicodeState: "recorded",
      unicode: {
        unicodeRecords: [{
          codePoint: 0x70,
          name: "LATIN SMALL LETTER P",
          generalCategory: "Ll"
        }]
      },
      diacriticInterpretationState: "not-applicable"
    });
  });

  it("distinguishes a missing Unicode database from missing record data", () => {
    const p = INITIAL_INVENTORY.find(entry => entry.sequence === "p")!;
    const noUnicode = createInventoryDatabase({ entries: [p], sources: SOURCES });
    const [unavailable] = resolveInventoryMatchesEnriched(parse("p"), noUnicode);
    expect(unavailable?.candidates[0]?.unicodeState).toBe("unavailable");

    const emptyUnicode = createUnicodeDatabase({
      records: [], unicodeVersion: "16.0.0", sourceUrl: "fixture"
    });
    const withEmptyUnicode = createInventoryDatabase({
      entries: [p], sources: SOURCES, unicodeDatabase: emptyUnicode
    });
    const [notRecorded] = resolveInventoryMatchesEnriched(parse("p"), withEmptyUnicode);
    expect(notRecorded?.candidates[0]?.unicodeState).toBe("not-recorded");
  });

  it("attaches only explicit diacritic interpretations to diacritic entries", () => {
    const mark = {
      id: "fixture.tilde",
      sequence: "\u0303",
      system: "ipa" as const,
      kind: "diacritic" as const,
      codePoints: [0x0303],
      provenance: { sourceIds: ["ipa-chart"], status: "unverified" as const }
    };
    const inventory = createInventoryDatabase({ entries: [mark], sources: SOURCES });
    const interpretation = {
      id: "fixture.tilde.interpretation",
      inventoryEntryId: mark.id,
      targetScope: "unspecified" as const,
      operation: "other" as const,
      meaning: "Synthetic fixture description.",
      provenance: {
        sourceIds: ["ipa-chart"],
        status: "unverified" as const,
        note: "Test fixture only; not an authoritative phonetic claim."
      }
    };
    const diacritics = createDiacriticDatabase({
      interpretations: [interpretation], inventory, sources: SOURCES
    });
    const [match] = resolveInventoryMatchesEnriched(parse("\u0303"), inventory, {
      diacriticDatabase: diacritics
    });
    expect(match?.candidates[0]).toMatchObject({
      diacriticInterpretations: [interpretation],
      diacriticInterpretationState: "recorded",
      annotationState: "unavailable",
      unicodeState: "unavailable"
    });
  });

  it("reports unavailable versus unrecorded diacritic interpretations", () => {
    const mark = {
      id: "fixture.mark",
      sequence: "\u0303",
      system: "ipa" as const,
      kind: "diacritic" as const,
      codePoints: [0x0303],
      provenance: { sourceIds: ["ipa-chart"], status: "unverified" as const }
    };
    const inventory = createInventoryDatabase({ entries: [mark], sources: SOURCES });
    const [withoutDb] = resolveInventoryMatchesEnriched(parse("\u0303"), inventory);
    expect(withoutDb?.candidates[0]?.diacriticInterpretationState).toBe("unavailable");
    const emptyDb = createDiacriticDatabase({ interpretations: [], inventory, sources: SOURCES });
    const [withDb] = resolveInventoryMatchesEnriched(parse("\u0303"), inventory, {
      diacriticDatabase: emptyDb
    });
    expect(withDb?.candidates[0]?.diacriticInterpretationState).toBe("not-recorded");
  });
});
