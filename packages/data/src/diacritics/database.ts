import type { DataSource, DatasetIdentity } from "../provenance.js";
import { validateDatasetIdentity } from "../provenance.js";
import type { InventoryDatabase } from "../inventory/database.js";
import { fingerprintDatasetContent } from "../fingerprint.js";
import type {
  DiacriticAttachment,
  DiacriticCompositionConstraint,
  DiacriticInterpretation
} from "./types.js";

export interface DiacriticDatabaseInput {
  readonly interpretations: readonly DiacriticInterpretation[];
  readonly dataset?: DatasetIdentity;
  readonly inventory: InventoryDatabase;
  readonly sources: readonly DataSource[];
}

export interface DiacriticDatabase {
  readonly dataset: DatasetIdentity | null;
  readonly interpretationCount: number;
  /** Exact inventory database instance used to validate interpretation links. */
  readonly inventory: InventoryDatabase;
  /** Immutable snapshot of the source registry used during construction. */
  readonly sources: readonly DataSource[];
  fingerprint(): Promise<string>;
  getById(id: string): DiacriticInterpretation | null;
  findByInventoryEntry(entryId: string): readonly DiacriticInterpretation[];
}

export interface DiacriticApplicationDatabaseInput {
  readonly attachments: readonly DiacriticAttachment[];
  readonly constraints?: readonly DiacriticCompositionConstraint[];
  readonly segmentCount: number;
  readonly inventory: InventoryDatabase;
  readonly interpretations: DiacriticDatabase;
  readonly sources: readonly DataSource[];
}

export interface DiacriticApplicationDatabase {
  readonly attachmentCount: number;
  readonly constraintCount: number;
  getById(id: string): DiacriticAttachment | null;
  findBySegment(segmentIndex: number): readonly DiacriticAttachment[];
  getConstraintsFor(leftInterpretationId: string, rightInterpretationId: string):
    readonly DiacriticCompositionConstraint[];
}

function validateProvenance(
  provenance: { readonly sourceIds: readonly string[]; readonly status: string; readonly locator?: string },
  sourceIds: ReadonlySet<string>,
  label: string
): void {
  if (provenance.sourceIds.length === 0) throw new Error(`${label} has no provenance source.`);
  for (const sourceId of provenance.sourceIds) {
    if (!sourceIds.has(sourceId)) throw new Error(`Unknown provenance source: ${sourceId}`);
  }
  if (provenance.status === "verified" && !provenance.locator) {
    throw new Error(`${label} requires a source locator.`);
  }
}

/** Indexes explicit source-backed interpretations without inferring IPA meaning. */
export function createDiacriticDatabase(input: DiacriticDatabaseInput): DiacriticDatabase {
  const dataset = validateDatasetIdentity(input.dataset);
  const sourceIds = new Set(input.sources.map(source => source.id));
  const byId = new Map<string, DiacriticInterpretation>();
  const byEntry = new Map<string, DiacriticInterpretation[]>();

  for (const interpretation of input.interpretations) {
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(interpretation.id)) {
      throw new TypeError(`Invalid diacritic interpretation id: ${interpretation.id}`);
    }
    if (byId.has(interpretation.id)) throw new Error(`Duplicate diacritic interpretation id: ${interpretation.id}`);
    const entry = input.inventory.getById(interpretation.inventoryEntryId);
    if (!entry) throw new Error(`Unknown inventory entry: ${interpretation.inventoryEntryId}`);
    if (entry.kind !== "diacritic") throw new Error(`Inventory entry ${entry.id} is not classified as a diacritic.`);
    if (!interpretation.meaning.trim()) throw new TypeError(`Diacritic interpretation ${interpretation.id} has an empty meaning.`);
    validateProvenance(interpretation.provenance, sourceIds, `Diacritic interpretation ${interpretation.id}`);
    const snapshot: DiacriticInterpretation = Object.freeze({
      ...interpretation,
      provenance: Object.freeze({ ...interpretation.provenance, sourceIds: Object.freeze([...interpretation.provenance.sourceIds]) })
    });
    byId.set(interpretation.id, snapshot);
    const linked = byEntry.get(entry.id) ?? [];
    linked.push(snapshot);
    byEntry.set(entry.id, linked);
  }

  const entryIndex = new Map([...byEntry].map(([key, values]) =>
    [key, Object.freeze([...values])] as const
  ));
  return Object.freeze({
    dataset,
    interpretationCount: byId.size,
    inventory: input.inventory,
    sources: Object.freeze(input.sources.map(source => Object.freeze({ ...source }))),
    fingerprint() {
      return fingerprintDatasetContent([...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    getById: (id: string) => byId.get(id) ?? null,
    findByInventoryEntry: (entryId: string) => entryIndex.get(entryId) ?? []
  });
}

/**
 * Validates attachment references and preserves source order. Composition
 * constraints are metadata only; no rule is silently applied or inferred.
 */
export function createDiacriticApplicationDatabase(
  input: DiacriticApplicationDatabaseInput
): DiacriticApplicationDatabase {
  if (!Number.isInteger(input.segmentCount) || input.segmentCount < 0) {
    throw new RangeError("segmentCount must be a non-negative integer.");
  }
  const byId = new Map<string, DiacriticAttachment>();
  const bySegment = new Map<number, DiacriticAttachment[]>();
  const sourceIds = new Set(input.sources.map(source => source.id));
  const constraints = input.constraints ?? [];
  const constraintIds = new Set<string>();
  const constraintsByPair = new Map<string, DiacriticCompositionConstraint[]>();

  for (const attachment of input.attachments) {
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(attachment.id)) {
      throw new TypeError(`Invalid diacritic attachment id: ${attachment.id}`);
    }
    if (byId.has(attachment.id)) throw new Error(`Duplicate diacritic attachment id: ${attachment.id}`);
    if (!Number.isInteger(attachment.segmentIndex) ||
        attachment.segmentIndex < 0 || attachment.segmentIndex >= input.segmentCount) {
      throw new RangeError(`Invalid segment index for attachment ${attachment.id}.`);
    }
    if (!Number.isInteger(attachment.order) || attachment.order < 0) {
      throw new RangeError(`Invalid source order for attachment ${attachment.id}.`);
    }
    const entry = input.inventory.getById(attachment.inventoryEntryId);
    if (!entry || entry.kind !== "diacritic") {
      throw new Error(`Attachment ${attachment.id} must reference a diacritic inventory entry.`);
    }
    const interpretation = input.interpretations.getById(attachment.interpretationId);
    if (!interpretation) throw new Error(`Unknown diacritic interpretation: ${attachment.interpretationId}`);
    if (interpretation.inventoryEntryId !== attachment.inventoryEntryId) {
      throw new Error(`Attachment ${attachment.id} interpretation does not match its inventory entry.`);
    }
    byId.set(attachment.id, attachment);
    const group = bySegment.get(attachment.segmentIndex) ?? [];
    group.push(attachment);
    bySegment.set(attachment.segmentIndex, group);
  }

  for (const [segmentIndex, group] of bySegment) {
    const orders = new Set<number>();
    for (const item of group) {
      if (orders.has(item.order)) throw new Error(`Duplicate diacritic source order at segment ${segmentIndex}.`);
      orders.add(item.order);
    }
    group.sort((a, b) => a.order - b.order);
  }

  for (const constraint of constraints) {
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(constraint.id)) {
      throw new TypeError(`Invalid diacritic composition constraint id: ${constraint.id}`);
    }
    if (constraintIds.has(constraint.id)) throw new Error(`Duplicate diacritic composition constraint id: ${constraint.id}`);
    if (!input.interpretations.getById(constraint.leftInterpretationId) ||
        !input.interpretations.getById(constraint.rightInterpretationId)) {
      throw new Error(`Composition constraint ${constraint.id} references an unknown interpretation.`);
    }
    validateProvenance(constraint.provenance, sourceIds, `Composition constraint ${constraint.id}`);
    constraintIds.add(constraint.id);
    const key = [constraint.leftInterpretationId, constraint.rightInterpretationId].join("\u0000");
    const pair = constraintsByPair.get(key) ?? [];
    pair.push(constraint);
    constraintsByPair.set(key, pair);
  }

  const frozenSegments = new Map([...bySegment].map(([key, value]) =>
    [key, Object.freeze([...value])] as const
  ));
  const frozenConstraints = new Map([...constraintsByPair].map(([key, value]) =>
    [key, Object.freeze([...value])] as const
  ));

  return Object.freeze({
    attachmentCount: byId.size,
    constraintCount: constraintIds.size,
    getById: (id: string) => byId.get(id) ?? null,
    findBySegment: (segmentIndex: number) => frozenSegments.get(segmentIndex) ?? [],
    getConstraintsFor: (leftId: string, rightId: string) => {
      const direct = frozenConstraints.get([leftId, rightId].join("\u0000")) ?? [];
      if (leftId === rightId) return direct;
      const reverse = frozenConstraints.get([rightId, leftId].join("\u0000")) ?? [];
      const symmetricReverse = reverse.filter((constraint) => constraint.relation !== "left-before-right");
      return symmetricReverse.length === 0 ? direct : Object.freeze([...direct, ...symmetricReverse]);
    }
  });
}
