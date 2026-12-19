import type { DataSource } from "../provenance.js";
import type { InventoryDatabase } from "../inventory/database.js";
import type { DiacriticInterpretation } from "./types.js";

export interface DiacriticDatabaseInput {
  readonly interpretations: readonly DiacriticInterpretation[];
  readonly inventory: InventoryDatabase;
  readonly sources: readonly DataSource[];
}

export interface DiacriticDatabase {
  readonly interpretationCount: number;
  getById(id: string): DiacriticInterpretation | null;
  findByInventoryEntry(entryId: string): readonly DiacriticInterpretation[];
}

/**
 * Indexes explicit source-backed diacritic interpretations. It deliberately
 * does not infer diacritic status from Unicode combining-mark properties.
 */
export function createDiacriticDatabase(input: DiacriticDatabaseInput): DiacriticDatabase {
  const sourceIds = new Set(input.sources.map(source => source.id));
  const byId = new Map<string, DiacriticInterpretation>();
  const byEntry = new Map<string, DiacriticInterpretation[]>();

  for (const interpretation of input.interpretations) {
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(interpretation.id)) {
      throw new TypeError(`Invalid diacritic interpretation id: ${interpretation.id}`);
    }
    if (byId.has(interpretation.id)) {
      throw new Error(`Duplicate diacritic interpretation id: ${interpretation.id}`);
    }
    const entry = input.inventory.getById(interpretation.inventoryEntryId);
    if (!entry) throw new Error(`Unknown inventory entry: ${interpretation.inventoryEntryId}`);
    if (entry.kind !== "diacritic") {
      throw new Error(`Inventory entry ${entry.id} is not classified as a diacritic.`);
    }
    if (interpretation.meaning.trim() === "") {
      throw new TypeError(`Diacritic interpretation ${interpretation.id} has an empty meaning.`);
    }
    if (interpretation.provenance.sourceIds.length === 0) {
      throw new Error(`Diacritic interpretation ${interpretation.id} has no provenance source.`);
    }
    for (const sourceId of interpretation.provenance.sourceIds) {
      if (!sourceIds.has(sourceId)) throw new Error(`Unknown provenance source: ${sourceId}`);
    }
    if (interpretation.provenance.status === "verified" && !interpretation.provenance.locator) {
      throw new Error(`Verified diacritic interpretation ${interpretation.id} requires a source locator.`);
    }

    byId.set(interpretation.id, interpretation);
    const linked = byEntry.get(entry.id) ?? [];
    linked.push(interpretation);
    byEntry.set(entry.id, linked);
  }

  const entryIndex = new Map([...byEntry].map(([key, values]) =>
    [key, Object.freeze([...values])] as const
  ));
  return Object.freeze({
    interpretationCount: byId.size,
    getById(id: string) {
      return byId.get(id) ?? null;
    },
    findByInventoryEntry(entryId: string) {
      return entryIndex.get(entryId) ?? [];
    }
  });
}
