import { describe, expect, it } from "vitest";
import { createInventoryDatabase } from "../packages/data/src/inventory/database.js";
import { INITIAL_INVENTORY } from "../packages/data/src/inventory/initial.js";
import { SOURCES } from "../packages/data/src/provenance.js";
import type { InventoryEntry } from "../packages/data/src/inventory/types.js";

describe("inventory database", () => {
  const db = createInventoryDatabase({ entries: INITIAL_INVENTORY, sources: SOURCES });

  it("indexes curated entries without treating them as a complete inventory", () => {
    expect(db.entryCount).toBe(8);
    expect(db.getById("ipa.p")?.sequence).toBe("p");
    expect(db.findBySequence("p").map(entry => entry.id)).toEqual(["ipa.p"]);
    expect(db.findByCodePoint(0x70).map(entry => entry.id)).toEqual(["ipa.p"]);
    expect(db.findBySystem("ipa")).toHaveLength(8);
    expect(db.findBySystem("extipa")).toEqual([]);
  });

  it("rejects duplicate identifiers and inconsistent code-point sequences", () => {
    expect(() => createInventoryDatabase({
      entries: [INITIAL_INVENTORY[0]!, INITIAL_INVENTORY[0]!], sources: SOURCES
    })).toThrow(/Duplicate inventory entry id/);
    const invalid: InventoryEntry = { ...INITIAL_INVENTORY[0]!, codePoints: [0x71] };
    expect(() => createInventoryDatabase({ entries: [invalid], sources: SOURCES }))
      .toThrow(/does not match literal sequence/);
  });

  it("requires known provenance sources when a registry is supplied", () => {
    const invalid: InventoryEntry = {
      ...INITIAL_INVENTORY[0]!,
      provenance: { ...INITIAL_INVENTORY[0]!.provenance, sourceIds: ["missing-source"] }
    };
    expect(() => createInventoryDatabase({ entries: [invalid], sources: SOURCES }))
      .toThrow(/unknown provenance source/);
  });

  it("can be queried without a Unicode database and returns null for unavailable joins", () => {
    expect(db.resolveUnicode("ipa.p")).toBeNull();
    expect(db.getById("missing")).toBeNull();
  });
});
