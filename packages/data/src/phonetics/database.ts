import type { DataSource, DatasetIdentity } from "../provenance.js";
import { validateDatasetIdentity } from "../provenance.js";
import type { InventoryDatabase } from "../inventory/database.js";
import type { PhoneticAnnotation } from "./types.js";
import { fingerprintDatasetContent } from "../fingerprint.js";

export interface PhoneticAnnotationDatabaseInput {
  readonly annotations: readonly PhoneticAnnotation[];
  readonly dataset?: DatasetIdentity;
  readonly inventory: InventoryDatabase;
  readonly sources: readonly DataSource[];
}

export interface PhoneticAnnotationDatabase {
  readonly dataset: DatasetIdentity | null;
  readonly annotationCount: number;
  /** Exact inventory database instance used to validate annotation links. */
  readonly inventory: InventoryDatabase;
  /** Immutable snapshot of the source registry used during construction. */
  readonly sources: readonly DataSource[];
  fingerprint(): Promise<string>;
  getById(id: string): PhoneticAnnotation | null;
  findByInventoryEntry(entryId: string): readonly PhoneticAnnotation[];
}

/** Validates links and provenance without filling in missing phonetic features. */
export function createPhoneticAnnotationDatabase(
  input: PhoneticAnnotationDatabaseInput
): PhoneticAnnotationDatabase {
  const dataset = validateDatasetIdentity(input.dataset);
  const sourceIds = new Set(input.sources.map(source => source.id));
  const byId = new Map<string, PhoneticAnnotation>();
  const byEntry = new Map<string, PhoneticAnnotation[]>();

  for (const annotation of input.annotations) {
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(annotation.id)) {
      throw new TypeError(`Invalid phonetic annotation id: ${annotation.id}`);
    }
    if (byId.has(annotation.id)) throw new Error(`Duplicate phonetic annotation id: ${annotation.id}`);
    if (!input.inventory.getById(annotation.inventoryEntryId)) {
      throw new Error(`Unknown inventory entry: ${annotation.inventoryEntryId}`);
    }
    if (annotation.provenance.sourceIds.length === 0) {
      throw new Error(`Phonetic annotation ${annotation.id} has no provenance source.`);
    }
    for (const sourceId of annotation.provenance.sourceIds) {
      if (!sourceIds.has(sourceId)) throw new Error(`Unknown provenance source: ${sourceId}`);
    }
    if (annotation.provenance.status === "verified" && !annotation.provenance.locator) {
      throw new Error(`Verified annotation ${annotation.id} requires a source locator.`);
    }
    if (annotation.description.class === "other" &&
        annotation.description.note !== undefined &&
        annotation.description.note.trim() === "") {
      throw new TypeError(`Annotation ${annotation.id} has an empty note.`);
    }

    const snapshot: PhoneticAnnotation = Object.freeze({
      ...annotation,
      description: Object.freeze({ ...annotation.description }),
      provenance: Object.freeze({ ...annotation.provenance, sourceIds: Object.freeze([...annotation.provenance.sourceIds]) })
    });
    byId.set(annotation.id, snapshot);
    const linked = byEntry.get(annotation.inventoryEntryId) ?? [];
    linked.push(snapshot);
    byEntry.set(annotation.inventoryEntryId, linked);
  }

  const entryIndex = new Map([...byEntry].map(([key, value]) =>
    [key, Object.freeze([...value])] as const
  ));
  return Object.freeze({
    dataset,
    annotationCount: byId.size,
    inventory: input.inventory,
    sources: Object.freeze(input.sources.map(source => Object.freeze({ ...source }))),
    fingerprint() {
      return fingerprintDatasetContent([...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    getById(id: string) {
      return byId.get(id) ?? null;
    },
    findByInventoryEntry(entryId: string) {
      return entryIndex.get(entryId) ?? [];
    }
  });
}
