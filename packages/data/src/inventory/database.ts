import type { UnicodeDatabase } from "../unicode/database.js";
import type { InventoryEntry, InventorySystem } from "./types.js";
import type { ContentReview, DataSource, DatasetIdentity, SourceSnapshotEvidence } from "../provenance.js";
import { validateDatasetIdentity } from "../provenance.js";
import { codePointsOf } from "./types.js";
import { fingerprintDatasetContent } from "../fingerprint.js";

export interface InventoryDatabaseInput {
  readonly entries: readonly InventoryEntry[];
  readonly dataset?: DatasetIdentity;
  readonly systems?: readonly InventorySystem[];
  readonly sources?: readonly DataSource[];
  readonly sourceSnapshots?: readonly SourceSnapshotEvidence[];
  readonly contentReviews?: readonly ContentReview[];
  readonly unicodeDatabase?: UnicodeDatabase;
}

export interface InventoryUnicodeMatch {
  readonly entry: InventoryEntry;
  readonly unicodeVersion: string;
  readonly sourceUrl: string;
  readonly sha256: string | null;
  readonly unicodeRecords: readonly ({ readonly codePoint: number; readonly name: string; readonly generalCategory: string } | null)[];
  readonly codePointResolutions: readonly import("../unicode/database.js").UnicodeCodePointResolution[];
}

export interface InventorySequenceResolution {
  readonly sequence: string;
  readonly codePoints: readonly number[];
  readonly candidates: readonly InventoryEntry[];
  readonly status: "unmatched" | "resolved" | "ambiguous";
}

export interface InventoryDatabase {
  readonly dataset: DatasetIdentity | null;
  readonly unicodeDatabase: UnicodeDatabase | null;
  readonly entryCount: number;
  /** Largest registered sequence length measured in Unicode scalar values. */
  readonly maxSequenceCodePoints: number;
  readonly sourceSnapshots: readonly SourceSnapshotEvidence[];
  readonly contentReviews: readonly ContentReview[];
  getSourceSnapshots(sourceId: string): readonly SourceSnapshotEvidence[];
  getContentReviews(recordId: string): readonly ContentReview[];
  fingerprint(): Promise<string>;
  getById(id: string): InventoryEntry | null;
  findBySequence(sequence: string): readonly InventoryEntry[];
  /** Exact literal-sequence lookup; multiple system memberships remain explicitly ambiguous. */
  resolveSequence(sequence: string, systems?: readonly InventorySystem[]): InventorySequenceResolution;
  findByCodePoint(codePoint: number): readonly InventoryEntry[];
  findBySystem(system: InventorySystem): readonly InventoryEntry[];
  resolveUnicode(entryId: string): InventoryUnicodeMatch | null;
}

/**
 * Build indexes for explicitly curated IPA/extIPA inventory entries.
 * Unicode records are joined only by the entry's literal code-point sequence;
 * this function never infers phonetic membership or meaning from Unicode data.
 */
export function createInventoryDatabase(input: InventoryDatabaseInput): InventoryDatabase {
  const dataset = validateDatasetIdentity(input.dataset);
  const allowedSystems = new Set(input.systems ?? ["ipa", "extipa", "shared", "unclassified"]);
  const knownSources = input.sources ? new Map(input.sources.map(source => [source.id, source])) : null;
  if (input.sources && knownSources!.size !== input.sources.length) throw new Error("Duplicate data source ID.");
  const byId = new Map<string, InventoryEntry>();
  const bySequence = new Map<string, InventoryEntry[]>();
  const byCodePoint = new Map<number, InventoryEntry[]>();
  const bySystem = new Map<InventorySystem, InventoryEntry[]>();
  let maxSequenceCodePoints = 0;

  for (const entry of input.entries) {
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(entry.id)) {
      throw new TypeError(`Invalid inventory entry id: ${entry.id}`);
    }
    if (byId.has(entry.id)) throw new Error(`Duplicate inventory entry id: ${entry.id}`);
    if (!allowedSystems.has(entry.system)) throw new Error(`Unsupported inventory system: ${entry.system}`);
    if (entry.sequence.length === 0) throw new TypeError(`Inventory entry ${entry.id} has an empty sequence.`);
    const actualCodePoints = codePointsOf(entry.sequence);
    maxSequenceCodePoints = Math.max(maxSequenceCodePoints, actualCodePoints.length);
    if (actualCodePoints.length !== entry.codePoints.length ||
        actualCodePoints.some((value, index) => value !== entry.codePoints[index])) {
      throw new Error(`Code point sequence does not match literal sequence for ${entry.id}.`);
    }
    if (entry.provenance.sourceIds.length === 0) {
      throw new Error(`Inventory entry ${entry.id} has no provenance source.`);
    }
    if (knownSources && entry.provenance.sourceIds.some(sourceId => !knownSources.has(sourceId))) {
      throw new Error(`Inventory entry ${entry.id} references an unknown provenance source.`);
    }

    const snapshot: InventoryEntry = Object.freeze({
      ...entry,
      codePoints: Object.freeze([...entry.codePoints]),
      provenance: Object.freeze({ ...entry.provenance, sourceIds: Object.freeze([...entry.provenance.sourceIds]) })
    });
    byId.set(entry.id, snapshot);
    const sequenceEntries = bySequence.get(entry.sequence) ?? [];
    sequenceEntries.push(snapshot);
    bySequence.set(entry.sequence, sequenceEntries);
    for (const codePoint of actualCodePoints) {
      const matches = byCodePoint.get(codePoint) ?? [];
      matches.push(snapshot);
      byCodePoint.set(codePoint, matches);
    }
    const systemEntries = bySystem.get(entry.system) ?? [];
    systemEntries.push(snapshot);
    bySystem.set(entry.system, systemEntries);
  }

  const sourceSnapshots = Object.freeze([...(input.sourceSnapshots ?? [])].map(snapshot => {
    if (!snapshot || typeof snapshot !== "object" || !knownSources?.has(snapshot.sourceId)) {
      throw new Error("Source snapshot references an unknown source.");
    }
    const source = knownSources.get(snapshot.sourceId)!;
    if (snapshot.sourceUrl !== source.url) throw new Error(`Source snapshot URL conflicts with source registry: ${snapshot.sourceId}`);
    const invalidFields = [
      ...(!/^[0-9a-f]{64}$/.test(snapshot.actualSha256) ? ["actualSha256"] : []),
      ...(snapshot.expectedSha256 !== null && !/^[0-9a-f]{64}$/.test(snapshot.expectedSha256) ? ["expectedSha256"] : []),
      ...(!Number.isSafeInteger(snapshot.byteLength) || snapshot.byteLength < 0 ? ["byteLength"] : []),
      ...(!isIsoDateTime(snapshot.retrievedAt) ? ["retrievedAt"] : []),
      ...(!(snapshot.mediaType === null || typeof snapshot.mediaType === "string") ? ["mediaType"] : []),
      ...(!["not-checked", "matched", "mismatched"].includes(snapshot.integrityStatus) ? ["integrityStatus"] : [])
    ];
    if (invalidFields.length) {
      throw new TypeError(`Invalid source snapshot evidence: ${snapshot.sourceId} (${invalidFields.join(", ")}).`);
    }
    const expectedStatus = snapshot.expectedSha256 === null ? "not-checked"
      : snapshot.actualSha256 === snapshot.expectedSha256 ? "matched" : "mismatched";
    if (snapshot.integrityStatus !== expectedStatus) throw new Error("Source snapshot integrity status is inconsistent with its digests.");
    return Object.freeze({ ...snapshot });
  }));
  const contentReviews = Object.freeze([...(input.contentReviews ?? [])].map(review => {
    if (!review || typeof review !== "object" || !knownSources?.has(review.sourceId)) {
      throw new Error("Content review references an unknown source.");
    }
    const reviewedEntry = byId.get(review.recordId);
    if (!reviewedEntry) throw new Error(`Content review references an unknown inventory record: ${review.recordId}`);
    if (!reviewedEntry.provenance.sourceIds.includes(review.sourceId)) {
      throw new Error(`Content review source is not listed in inventory provenance: ${review.recordId}`);
    }
    if (!["not-reviewed", "supported", "contradicted", "inconclusive"].includes(review.status) ||
        typeof review.locator !== "string" || !review.locator.trim()) {
      throw new TypeError("Invalid content review evidence.");
    }
    if (review.status === "not-reviewed") {
      if (review.method !== null || review.reviewer !== null || review.reviewedAt !== null) {
        throw new Error("Not-reviewed content cannot contain review claims.");
      }
    } else if (typeof review.method !== "string" || !review.method.trim() ||
        typeof review.reviewer !== "string" || !review.reviewer.trim() ||
        typeof review.reviewedAt !== "string" || !isIsoDateTime(review.reviewedAt)) {
      throw new Error("Reviewed content requires method, reviewer, and a valid timestamp.");
    }
    return Object.freeze({ ...review });
  }));
  const freezeIndex = <K>(index: Map<K, InventoryEntry[]>) =>
    new Map([...index].map(([key, values]) => [key, Object.freeze([...values])] as const));
  const sequenceIndex = freezeIndex(bySequence);
  const codePointIndex = freezeIndex(byCodePoint);
  const systemIndex = freezeIndex(bySystem);

  return Object.freeze({
    dataset,
    unicodeDatabase: input.unicodeDatabase ?? null,
    entryCount: byId.size,
    maxSequenceCodePoints,
    sourceSnapshots,
    contentReviews,
    getSourceSnapshots(sourceId: string) {
      return Object.freeze(sourceSnapshots.filter(snapshot => snapshot.sourceId === sourceId));
    },
    getContentReviews(recordId: string) {
      return Object.freeze(contentReviews.filter(review => review.recordId === recordId));
    },
    fingerprint() {
      const content = [...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      return fingerprintDatasetContent(content);
    },
    getById(id: string) {
      return byId.get(id) ?? null;
    },
    findBySequence(sequence: string) {
      return sequenceIndex.get(sequence) ?? [];
    },
    resolveSequence(sequence: string, systems?: readonly InventorySystem[]) {
      if (typeof sequence !== "string" || sequence.length === 0) {
        throw new TypeError("Inventory sequence resolution requires a non-empty string.");
      }
      const allowed = systems === undefined ? null : new Set(systems);
      if (allowed && [...allowed].some(system => !allowedSystems.has(system))) {
        throw new Error("Inventory sequence resolution requested an unsupported system.");
      }
      const candidates = (sequenceIndex.get(sequence) ?? [])
        .filter(entry => !allowed || allowed.has(entry.system));
      return Object.freeze({
        sequence,
        codePoints: Object.freeze(codePointsOf(sequence)),
        candidates: Object.freeze(candidates),
        status: candidates.length === 0 ? "unmatched" as const
          : candidates.length === 1 ? "resolved" as const : "ambiguous" as const
      });
    },
    findByCodePoint(codePoint: number) {
      if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
        throw new RangeError(`Invalid Unicode code point: ${codePoint}`);
      }
      return codePointIndex.get(codePoint) ?? [];
    },
    findBySystem(system: InventorySystem) {
      return systemIndex.get(system) ?? [];
    },
    resolveUnicode(entryId: string) {
      const entry = byId.get(entryId);
      if (!entry || !input.unicodeDatabase) return null;
      return Object.freeze({
        entry,
        unicodeVersion: input.unicodeDatabase.unicodeVersion,
        sourceUrl: input.unicodeDatabase.sourceUrl,
        sha256: input.unicodeDatabase.sha256,
        unicodeRecords: Object.freeze(entry.codePoints.map(codePoint => {
          const record = input.unicodeDatabase!.getByCodePoint(codePoint);
          return record ? Object.freeze({
            codePoint: record.codePoint,
            name: record.name,
            generalCategory: record.generalCategory
          }) : null;
        })),
        codePointResolutions: Object.freeze(entry.codePoints.map(codePoint =>
          input.unicodeDatabase!.resolveCodePoint(codePoint)
        ))
      });
    }
  });
}

function isIsoDateTime(value: string): boolean {
  return /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?(?:Z|[+-]\\d{2}:\\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value));
}
