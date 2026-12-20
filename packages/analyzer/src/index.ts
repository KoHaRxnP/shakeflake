import type { PhoneticExpression, SourceSpan } from "@shakeflake/core";
import { INITIAL_INVENTORY } from "@shakeflake/data";
import type { DataSource, InventoryDatabase, InventoryEntry, InventorySystem, Provenance } from "@shakeflake/data";
import { parse } from "@shakeflake/parser";

export interface LexicalAtomAnalysis {
  readonly raw: string;
  readonly inventoryId: string | null;
  /** True means a matching project record exists, not that its interpretation is authoritative. */
  readonly inventoryMatch: boolean;
  readonly provenanceStatus?: "verified" | "partially-verified" | "unverified";
  readonly label?: string;
  readonly system?: string;
}

/** @deprecated Use LexicalAtomAnalysis; retained for source compatibility. */
export type SegmentAnalysis = LexicalAtomAnalysis;

export interface InventorySequenceMatch {
  readonly sequence: string;
  readonly startTokenIndex: number;
  readonly endTokenIndex: number;
  readonly span: SourceSpan;
  readonly status: "resolved" | "ambiguous";
  readonly candidates: readonly InventoryEntry[];
}

/**
 * Look up seed records without inferring phonetic facts. This legacy helper
 * intentionally performs one-token lookups only.
 */
export function analyze(expression: PhoneticExpression): LexicalAtomAnalysis[] {
  return expression.tokens.map((token) => {
    if (token.kind !== "lexical-atom") {
      return { raw: token.raw, inventoryId: null, inventoryMatch: false };
    }

    const entry = INITIAL_INVENTORY.find((candidate) => candidate.sequence === token.raw);
    if (!entry) return { raw: token.raw, inventoryId: null, inventoryMatch: false };

    return {
      raw: token.raw,
      inventoryId: entry.id,
      inventoryMatch: true,
      provenanceStatus: entry.provenance.status,
      ...(entry.label ? { label: entry.label } : {}),
      system: entry.system
    };
  });
}

/**
 * Finds exact inventory sequences over contiguous parser-token boundaries.
 * It preserves the original token stream and returns every matching span:
 * no longest-match selection, normalization, or phonetic inference occurs.
 */
export function resolveInventoryMatches(
  expression: PhoneticExpression,
  database: InventoryDatabase,
  systems?: readonly InventorySystem[]
): InventorySequenceMatch[] {
  const tokens = expression.tokens;
  const matches: InventorySequenceMatch[] = [];
  if (database.maxSequenceCodePoints === 0) return matches;

  for (let start = 0; start < tokens.length; start += 1) {
    let sequence = "";
    let sequenceCodePoints = 0;
    for (let end = start; end < tokens.length; end += 1) {
      const token = tokens[end]!;
      if (end > start && tokens[end - 1]!.span.end !== token.span.start) break;
      sequenceCodePoints += Array.from(token.raw).length;
      if (sequenceCodePoints > database.maxSequenceCodePoints) break;
      sequence += token.raw;

      const resolution = database.resolveSequence(sequence, systems);
      if (resolution.status === "unmatched") continue;
      matches.push(Object.freeze({
        sequence,
        startTokenIndex: start,
        endTokenIndex: end,
        span: Object.freeze({
          start: tokens[start]!.span.start,
          end: token.span.end
        }),
        status: resolution.status,
        candidates: resolution.candidates
      }));
    }
  }
  return matches;
}


export interface InventoryCandidateAnalysis {
  readonly entry: InventoryEntry;
  /** Inventory-record evidence; this does not verify its phonetic interpretation. */
  readonly inventoryProvenance: InventoryEntry["provenance"];
  /** null means no annotation database was supplied. */
  readonly phoneticAnnotations: readonly import("@shakeflake/data").PhoneticAnnotation[];
  readonly annotationState: "unavailable" | "not-recorded" | "recorded";
}

export interface DetailedInventorySequenceMatch extends Omit<InventorySequenceMatch, "candidates"> {
  readonly candidates: readonly InventoryCandidateAnalysis[];
}

/**
 * Resolves literal inventory spans and attaches separately curated phonetic
 * annotations to each candidate. Ambiguous inventory matches stay ambiguous;
 * annotations are never used to select or rank a candidate.
 */
export function resolveInventoryMatchesDetailed(
  expression: PhoneticExpression,
  database: InventoryDatabase,
  phoneticDatabase?: import("@shakeflake/data").PhoneticAnnotationDatabase,
  systems?: readonly InventorySystem[]
): DetailedInventorySequenceMatch[] {
  return resolveInventoryMatches(expression, database, systems).map((match) => ({
    ...match,
    candidates: Object.freeze(match.candidates.map((entry) => {
      const annotations = phoneticDatabase
        ? phoneticDatabase.findByInventoryEntry(entry.id)
        : [];
      return Object.freeze({
        entry,
        inventoryProvenance: entry.provenance,
        phoneticAnnotations: annotations,
        annotationState: phoneticDatabase
          ? annotations.length > 0 ? "recorded" as const : "not-recorded" as const
          : "unavailable" as const
      });
    }))
  }));
}


export interface ProvenanceEvidence {
  readonly category: "inventory" | "phonetic-annotation" | "diacritic-interpretation";
  readonly recordId: string;
  readonly provenance: Provenance;
  readonly sources: readonly DataSource[];
  readonly unresolvedSourceIds: readonly string[];
}

export interface EnrichedInventoryCandidateAnalysis extends InventoryCandidateAnalysis {
  readonly provenanceEvidence: readonly ProvenanceEvidence[];
  readonly provenanceResolution: "unavailable" | "complete" | "incomplete";
  /** Acquisition snapshots for sources cited by this inventory record. */
  readonly sourceSnapshots: readonly import("@shakeflake/data").SourceSnapshotEvidence[];
  /** Explicit record-to-source reviews for this inventory record. */
  readonly contentReviews: readonly import("@shakeflake/data").ContentReview[];
  /** null means the inventory database has no Unicode database attached. */
  readonly unicode: import("@shakeflake/data").InventoryUnicodeMatch | null;
  readonly unicodeState: "unavailable" | "not-recorded" | "range-only" | "partially-recorded" | "recorded";
  /** null means no diacritic interpretation database was supplied. */
  readonly diacriticInterpretations: readonly import("@shakeflake/data").DiacriticInterpretation[];
  readonly diacriticInterpretationState: "unavailable" | "not-recorded" | "recorded" | "not-applicable";
}

export interface EnrichedInventorySequenceMatch extends Omit<DetailedInventorySequenceMatch, "candidates"> {
  readonly candidates: readonly EnrichedInventoryCandidateAnalysis[];
}

/**
 * Adds literal Unicode metadata and explicitly curated diacritic interpretations
 * to each inventory candidate. Unicode properties never create IPA membership
 * or phonetic meaning. No candidate is selected from annotation content.
 */
export function resolveInventoryMatchesEnriched(
  expression: PhoneticExpression,
  database: InventoryDatabase,
  options: {
    readonly phoneticDatabase?: import("@shakeflake/data").PhoneticAnnotationDatabase;
    readonly diacriticDatabase?: import("@shakeflake/data").DiacriticDatabase;
    readonly sources?: readonly DataSource[];
    readonly systems?: readonly InventorySystem[];
  } = {}
): EnrichedInventorySequenceMatch[] {
  return resolveInventoryMatchesDetailed(
    expression,
    database,
    options.phoneticDatabase,
    options.systems
  ).map((match) => ({
    ...match,
    candidates: Object.freeze(match.candidates.map((candidate) => {
      const unicode = database.resolveUnicode(candidate.entry.id);
      const unicodeRecords = unicode?.unicodeRecords ?? [];
      const recordCount = unicodeRecords.filter(record => record !== null).length;
      const rangeCount = unicode?.codePointResolutions.filter(result => result.status === "range").length ?? 0;
      const representedCount = recordCount + rangeCount;
      const unicodeState = unicode === null
        ? "unavailable" as const
        : representedCount === 0
          ? "not-recorded" as const
          : recordCount === 0
            ? "range-only" as const
            : representedCount === unicode.codePointResolutions.length && rangeCount === 0
              ? "recorded" as const
              : "partially-recorded" as const;
      const isDiacritic = candidate.entry.kind === "diacritic";
      const interpretations = isDiacritic && options.diacriticDatabase
        ? options.diacriticDatabase.findByInventoryEntry(candidate.entry.id)
        : [];
      const evidenceInputs: { category: ProvenanceEvidence["category"]; recordId: string; provenance: Provenance }[] = [
        { category: "inventory", recordId: candidate.entry.id, provenance: candidate.inventoryProvenance },
        ...candidate.phoneticAnnotations.map(annotation => ({
          category: "phonetic-annotation" as const, recordId: annotation.id, provenance: annotation.provenance
        })),
        ...interpretations.map(interpretation => ({
          category: "diacritic-interpretation" as const, recordId: interpretation.id, provenance: interpretation.provenance
        }))
      ];
      const provenanceEvidence: ProvenanceEvidence[] = options.sources
        ? evidenceInputs.map(item => {
            const sources = item.provenance.sourceIds
              .map(id => options.sources!.find(source => source.id === id))
              .filter((source): source is DataSource => source !== undefined);
            const resolvedIds = new Set(sources.map(source => source.id));
            return Object.freeze({
              ...item,
              sources: Object.freeze(sources),
              unresolvedSourceIds: Object.freeze(item.provenance.sourceIds.filter(id => !resolvedIds.has(id)))
            });
          })
        : [];
      const provenanceResolution = !options.sources
        ? "unavailable" as const
        : provenanceEvidence.every(item => item.unresolvedSourceIds.length === 0)
          ? "complete" as const
          : "incomplete" as const;
      return Object.freeze({
        ...candidate,
        provenanceEvidence: Object.freeze(provenanceEvidence),
        provenanceResolution,
        sourceSnapshots: Object.freeze(candidate.inventoryProvenance.sourceIds.flatMap(sourceId =>
          database.getSourceSnapshots(sourceId)
        )),
        contentReviews: database.getContentReviews(candidate.entry.id),
        unicode,
        unicodeState,
        diacriticInterpretations: interpretations,
        diacriticInterpretationState: !isDiacritic
          ? "not-applicable" as const
          : options.diacriticDatabase
            ? interpretations.length > 0 ? "recorded" as const : "not-recorded" as const
            : "unavailable" as const
      });
    }))
  }));
}


export interface AnalysisRuntimeIdentity {
  /** Declared package versions for the code that participates in analysis. */
  readonly analyzerVersion: string;
  readonly coreVersion: string;
  readonly dataVersion: string;
}

export interface AnalysisRecordMetadata {
  /** Exact parser package version used to produce the supplied expression. */
  readonly parserVersion: string;
  /** Caller-supplied package versions; these are declarations, not binary attestations. */
  readonly runtime?: AnalysisRuntimeIdentity;
  /** Caller-supplied parse options; include every non-default option used. */
  readonly parseOptions?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ReproducibleAnalysisRecord {
  readonly schemaVersion: 1;
  readonly input: { readonly source: string; readonly sha256: string };
  readonly parser: {
    readonly version: string;
    readonly notation: PhoneticExpression["notation"];
    readonly options: Readonly<Record<string, string | number | boolean | null>>;
  };
  /** Optional for backwards compatibility; absent identities cannot be fully verified. */
  readonly runtime?: AnalysisRuntimeIdentity;
  readonly datasets: AnalysisContextManifest;
}

/**
 * Captures the exact source, caller-declared parser version/options, and the
 * content-fingerprinted dataset manifest. This records execution inputs; it
 * does not serialize analysis outputs or guarantee runtime equivalence.
 */
export async function createAnalysisRecord(
  context: AnalysisContext,
  expression: PhoneticExpression,
  metadata: AnalysisRecordMetadata
): Promise<ReproducibleAnalysisRecord> {
  if (!metadata.parserVersion.trim()) throw new TypeError("Parser version must be non-empty.");
  if (metadata.runtime && !isRuntimeIdentity(metadata.runtime)) {
    throw new TypeError("Runtime identity must declare non-empty analyzer, core, and data package versions.");
  }
  const options = Object.freeze({ ...(metadata.parseOptions ?? {}) });
  for (const [key, value] of Object.entries(options)) {
    if (!key.trim() || (value !== null && !["string", "number", "boolean"].includes(typeof value)) ||
        (typeof value === "number" && !Number.isFinite(value))) {
      throw new TypeError(`Invalid parse option value for "${key}".`);
    }
  }
  const [inputFingerprint, datasets] = await Promise.all([
    import("@shakeflake/data").then(({ fingerprintDatasetContent }) =>
      fingerprintDatasetContent({ source: expression.source, notation: expression.notation, options })
    ),
    context.createReproducibilityManifest()
  ]);
  return Object.freeze({
    schemaVersion: 1,
    input: Object.freeze({ source: expression.source, sha256: inputFingerprint }),
    parser: Object.freeze({ version: metadata.parserVersion, notation: expression.notation, options }),
    ...(metadata.runtime ? { runtime: Object.freeze({ ...metadata.runtime }) } : {}),
    datasets
  });
}

export interface AnalysisArtifact {
  readonly schemaVersion: 1;
  readonly record: ReproducibleAnalysisRecord;
  readonly result: {
    readonly matches: readonly EnrichedInventorySequenceMatch[];
    readonly diagnostics: readonly PhoneticExpression["diagnostics"][number][];
    readonly tokenCount: number;
  };
}

/**
 * Produces a portable analysis snapshot containing reproducibility inputs and
 * enriched inventory-resolution output. The artifact deliberately preserves
 * ambiguous candidates and parser diagnostics instead of selecting a result.
 */
export async function createAnalysisArtifact(
  context: AnalysisContext,
  expression: PhoneticExpression,
  metadata: AnalysisRecordMetadata
): Promise<AnalysisArtifact> {
  const [record, matches] = await Promise.all([
    createAnalysisRecord(context, expression, metadata),
    Promise.resolve(context.resolveEnriched(expression))
  ]);
  return Object.freeze({
    schemaVersion: 1,
    record,
    result: Object.freeze({
      matches: Object.freeze(matches),
      diagnostics: Object.freeze(expression.diagnostics.map(diagnostic =>
        Object.freeze({ ...diagnostic, span: Object.freeze({ ...diagnostic.span }) })
      )),
      tokenCount: expression.tokens.length
    })
  });
}


export type AnalysisArtifactVerification =
  | { readonly status: "reproduced"; readonly differences: readonly [] }
  | { readonly status: "not-reproduced"; readonly differences: readonly string[] }
  | { readonly status: "incompatible"; readonly differences: readonly string[] };

/**
 * Re-runs parsing and enriched inventory resolution against the supplied
 * context, then compares the new result and dataset fingerprints with the
 * stored snapshot. Parser version is caller-declared and must be matched
 * explicitly; this function never silently assumes version equivalence.
 */
export async function verifyAnalysisArtifact(
  artifact: AnalysisArtifact,
  context: AnalysisContext,
  options: { readonly parserVersion: string; readonly runtime?: AnalysisRuntimeIdentity }
): Promise<AnalysisArtifactVerification> {
  assertAnalysisArtifact(artifact);
  if (!isNonEmptyString(options.parserVersion)) {
    throw new TypeError("A non-empty runtime parser version is required.");
  }
  const differences: string[] = [];
  if (artifact.record.parser.version !== options.parserVersion) {
    return {
      status: "incompatible",
      differences: ["parser.version"]
    };
  }
  if (!artifact.record.runtime || !options.runtime || !isRuntimeIdentity(options.runtime)) {
    return {
      status: "incompatible",
      differences: ["runtime.identity"]
    };
  }
  for (const key of ["analyzerVersion", "coreVersion", "dataVersion"] as const) {
    if (artifact.record.runtime[key] !== options.runtime[key]) {
      differences.push(`runtime.${key}`);
    }
  }
  if (differences.length > 0) {
    return { status: "incompatible", differences: Object.freeze(differences) };
  }

  const currentManifest = await context.createReproducibilityManifest();
  const { canonicalizeDatasetContent } = await import("@shakeflake/data");
  if (canonicalizeDatasetContent(currentManifest) !==
      canonicalizeDatasetContent(artifact.record.datasets)) {
    differences.push("datasets.manifest");
  }

  const parseOptions = artifact.record.parser.options;
  const unsupportedOptions = Object.keys(parseOptions).filter(key => key !== "requireDelimiters" && key !== "notation");
  if (unsupportedOptions.length > 0) {
    return {
      status: "incompatible",
      differences: Object.freeze([
        ...differences,
        ...unsupportedOptions.map(key => `parser.options.${key}`)
      ])
    };
  }
  if (parseOptions.notation !== undefined && parseOptions.notation !== artifact.record.parser.notation) {
    return {
      status: "incompatible",
      differences: Object.freeze([...differences, "parser.options.notation"])
    };
  }
  const parsed = parse(artifact.record.input.source, {
    notation: artifact.record.parser.notation,
    ...(typeof parseOptions.requireDelimiters === "boolean"
      ? { requireDelimiters: parseOptions.requireDelimiters }
      : {})
  });
  const actualInputDigest = await (await import("@shakeflake/data")).fingerprintDatasetContent({
    source: parsed.source,
    notation: parsed.notation,
    options: parseOptions
  });
  if (actualInputDigest !== artifact.record.input.sha256) {
    differences.push("input.digest");
  }

  const actualResult = {
    matches: context.resolveEnriched(parsed),
    diagnostics: parsed.diagnostics,
    tokenCount: parsed.tokens.length
  };
  if (canonicalizeDatasetContent(actualResult) !==
      canonicalizeDatasetContent(artifact.result)) {
    differences.push("result");
  }

  return differences.length === 0
    ? { status: "reproduced", differences: [] }
    : { status: "not-reproduced", differences: Object.freeze(differences) };
}

export interface SerializedAnalysisArtifact {
  readonly format: "shakeflake-analysis-artifact";
  readonly formatVersion: 1;
  readonly payload: AnalysisArtifact;
  readonly integrity: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isRuntimeIdentity(value: unknown): value is AnalysisRuntimeIdentity {
  return isPlainRecord(value) &&
    isNonEmptyString(value.analyzerVersion) &&
    isNonEmptyString(value.coreVersion) &&
    isNonEmptyString(value.dataVersion);
}

function assertProvenance(value: unknown): asserts value is Provenance {
  if (!isPlainRecord(value) || !Array.isArray(value.sourceIds) ||
      !value.sourceIds.every(isNonEmptyString) ||
      !["verified", "partially-verified", "unverified"].includes(String(value.status)) ||
      (value.locator !== undefined && typeof value.locator !== "string") ||
      (value.note !== undefined && typeof value.note !== "string")) {
    throw new TypeError("Invalid provenance in Shakeflake analysis artifact.");
  }
}

function assertDatasetIdentity(value: unknown): void {
  if (value === null) return;
  if (!isPlainRecord(value) || !isNonEmptyString(value.id) ||
      !isNonEmptyString(value.version) || !isNonEmptyString(value.schemaVersion)) {
    throw new TypeError("Invalid dataset identity in Shakeflake analysis artifact.");
  }
}

function assertDatasetManifest(value: unknown): void {
  if (value === null) return;
  if (!isPlainRecord(value) || !Number.isSafeInteger(value.recordCount) ||
      (value.recordCount as number) < 0 || !("identity" in value)) {
    throw new TypeError("Invalid dataset manifest in Shakeflake analysis artifact.");
  }
  assertDatasetIdentity(value.identity);
}

function assertAnalysisManifest(value: unknown): void {
  if (!isPlainRecord(value) || value.schemaVersion !== 1 ||
      !["complete", "partial"].includes(String(value.identityCoverage)) ||
      !isPlainRecord(value.contentFingerprints) ||
      !("inventory" in value) || !("phonetics" in value) ||
      !("diacritics" in value) || !("unicode" in value) ||
      !(value.systems === null || (Array.isArray(value.systems) &&
        value.systems.every(system => ["ipa", "extipa", "shared", "unclassified"].includes(String(system))))) ||
      !(value.sourceIds === null || (Array.isArray(value.sourceIds) && value.sourceIds.every(isNonEmptyString)))) {
    throw new TypeError("Invalid analysis dataset manifest.");
  }
  assertDatasetManifest(value.inventory);
  assertDatasetManifest(value.phonetics);
  assertDatasetManifest(value.diacritics);
  if (value.unicode !== null) {
    const unicode = value.unicode;
    if (!isPlainRecord(unicode) || !isNonEmptyString(unicode.unicodeVersion) ||
        !isNonEmptyString(unicode.sourceUrl) ||
        !(unicode.sha256 === null || (typeof unicode.sha256 === "string" &&
          /^[0-9a-f]{64}$/i.test(unicode.sha256))) ||
        !Number.isSafeInteger(unicode.recordCount) || (unicode.recordCount as number) < 0 ||
        !Number.isSafeInteger(unicode.rangeCount) || (unicode.rangeCount as number) < 0 ||
        !("dataset" in unicode)) {
      throw new TypeError("Invalid Unicode dataset manifest.");
    }
    assertDatasetIdentity(unicode.dataset);
  }
  for (const key of ["inventory", "phonetics", "diacritics", "unicode"]) {
    const fingerprint = value.contentFingerprints[key];
    if (fingerprint !== null && (typeof fingerprint !== "string" ||
        !/^sha256:[0-9a-f]{64}$/.test(fingerprint))) {
      throw new TypeError(`Invalid ${key} dataset fingerprint.`);
    }
  }
}

function assertAnalysisArtifact(value: unknown): asserts value is AnalysisArtifact {
  if (!isPlainRecord(value) || value.schemaVersion !== 1 ||
      !isPlainRecord(value.record) || value.record.schemaVersion !== 1 ||
      !isPlainRecord(value.record.input) ||
      typeof value.record.input.source !== "string" ||
      typeof value.record.input.sha256 !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(value.record.input.sha256) ||
      !isPlainRecord(value.record.parser) ||
      !isNonEmptyString(value.record.parser.version) ||
      !["ipa", "extipa", "unknown"].includes(String(value.record.parser.notation)) ||
      !isPlainRecord(value.record.parser.options) ||
      (value.record.runtime !== undefined && !isRuntimeIdentity(value.record.runtime)) ||
      !Object.entries(value.record.parser.options).every(([key, item]) =>
        key.trim().length > 0 && (item === null || typeof item === "string" ||
          typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item)))) ||
      !isPlainRecord(value.result) ||
      !Array.isArray(value.result.matches) ||
      !Array.isArray(value.result.diagnostics) ||
      !Number.isSafeInteger(value.result.tokenCount) || (value.result.tokenCount as number) < 0) {
    throw new TypeError("Invalid Shakeflake analysis artifact structure.");
  }
  assertAnalysisManifest(value.record.datasets);

  for (const match of value.result.matches) {
    if (!isPlainRecord(match) || typeof match.sequence !== "string" ||
        !Number.isSafeInteger(match.startTokenIndex) ||
        !Number.isSafeInteger(match.endTokenIndex) ||
        (match.startTokenIndex as number) < 0 ||
        (match.endTokenIndex as number) < (match.startTokenIndex as number) ||
        !isPlainRecord(match.span) ||
        !Number.isSafeInteger(match.span.start) ||
        !Number.isSafeInteger(match.span.end) ||
        (match.span.start as number) < 0 ||
        (match.span.end as number) < (match.span.start as number) ||
        !["resolved", "ambiguous"].includes(String(match.status)) ||
        !Array.isArray(match.candidates) ||
        (match.status === "resolved" && match.candidates.length !== 1) ||
        (match.status === "ambiguous" && match.candidates.length < 2)) {
      throw new TypeError("Invalid inventory match in Shakeflake analysis artifact.");
    }
    for (const candidate of match.candidates) {
      if (!isPlainRecord(candidate) || !isPlainRecord(candidate.entry) ||
          !isNonEmptyString(candidate.entry.id) || !isNonEmptyString(candidate.entry.sequence) ||
          !["ipa", "extipa", "shared", "unclassified"].includes(String(candidate.entry.system)) ||
          !["base-symbol", "diacritic", "suprasegmental", "other"].includes(String(candidate.entry.kind)) ||
          !Array.isArray(candidate.entry.codePoints) ||
          !candidate.entry.codePoints.every(point => Number.isSafeInteger(point) &&
            (point as number) >= 0 && (point as number) <= 0x10ffff) ||
          !isPlainRecord(candidate.inventoryProvenance) ||
          !Array.isArray(candidate.phoneticAnnotations) ||
          !Array.isArray(candidate.provenanceEvidence) ||
          !Array.isArray(candidate.sourceSnapshots) ||
          !Array.isArray(candidate.contentReviews) ||
          !["unavailable", "complete", "incomplete"].includes(String(candidate.provenanceResolution)) ||
          !["unavailable", "not-recorded", "range-only", "partially-recorded", "recorded"].includes(String(candidate.unicodeState)) ||
          !["unavailable", "not-recorded", "recorded", "not-applicable"].includes(String(candidate.diacriticInterpretationState)) ||
          !Array.isArray(candidate.diacriticInterpretations)) {
        throw new TypeError("Invalid inventory candidate in Shakeflake analysis artifact.");
      }
      if (candidate.entry.sequence !== match.sequence) {
        throw new TypeError("Inventory candidate sequence does not match its enclosing match.");
      }
      assertProvenance(candidate.inventoryProvenance);
      for (const annotation of candidate.phoneticAnnotations) {
        if (!isPlainRecord(annotation) || !isNonEmptyString(annotation.id) ||
            !isNonEmptyString(annotation.inventoryEntryId) ||
            !isPlainRecord(annotation.description) || !isPlainRecord(annotation.provenance)) {
          throw new TypeError("Invalid phonetic annotation in analysis artifact.");
        }
        assertProvenance(annotation.provenance);
      }
      for (const interpretation of candidate.diacriticInterpretations) {
        if (!isPlainRecord(interpretation) || !isNonEmptyString(interpretation.id) ||
            !isNonEmptyString(interpretation.inventoryEntryId) ||
            !isNonEmptyString(interpretation.meaning) ||
            !isPlainRecord(interpretation.provenance)) {
          throw new TypeError("Invalid diacritic interpretation in analysis artifact.");
        }
        assertProvenance(interpretation.provenance);
      }
      for (const snapshot of candidate.sourceSnapshots) {
        if (!isPlainRecord(snapshot) || !isNonEmptyString(snapshot.sourceId) ||
            !isNonEmptyString(snapshot.sourceUrl) || !isNonEmptyString(snapshot.retrievedAt) ||
            !Number.isSafeInteger(snapshot.byteLength) || (snapshot.byteLength as number) < 0 ||
            !/^[0-9a-f]{64}$/.test(String(snapshot.actualSha256)) ||
            !(snapshot.expectedSha256 === null || /^[0-9a-f]{64}$/.test(String(snapshot.expectedSha256))) ||
            !["not-checked", "matched", "mismatched"].includes(String(snapshot.integrityStatus))) {
          throw new TypeError("Invalid source snapshot evidence in analysis artifact.");
        }
      }
      for (const review of candidate.contentReviews) {
        if (!isPlainRecord(review) || review.recordId !== candidate.entry.id ||
            !isNonEmptyString(review.sourceId) || !isNonEmptyString(review.locator) ||
            !["not-reviewed", "supported", "contradicted", "inconclusive"].includes(String(review.status))) {
          throw new TypeError("Invalid content review evidence in analysis artifact.");
        }
      }
      for (const evidence of candidate.provenanceEvidence) {
        if (!isPlainRecord(evidence) ||
            !["inventory", "phonetic-annotation", "diacritic-interpretation"].includes(String(evidence.category)) ||
            !isNonEmptyString(evidence.recordId) || !isPlainRecord(evidence.provenance) ||
            !Array.isArray(evidence.sources) || !Array.isArray(evidence.unresolvedSourceIds) ||
            !evidence.unresolvedSourceIds.every(isNonEmptyString)) {
          throw new TypeError("Invalid provenance evidence in analysis artifact.");
        }
        assertProvenance(evidence.provenance);
        for (const source of evidence.sources) {
          if (!isPlainRecord(source) || !isNonEmptyString(source.id) ||
              !isNonEmptyString(source.title) || !isNonEmptyString(source.url) ||
              !["official-ipa", "unicode", "publication", "project"].includes(String(source.kind))) {
            throw new TypeError("Invalid provenance source in analysis artifact.");
          }
        }
      }
    }
  }
  for (const diagnostic of value.result.diagnostics) {
    if (!isPlainRecord(diagnostic) || !isNonEmptyString(diagnostic.code) ||
        typeof diagnostic.message !== "string" || !isPlainRecord(diagnostic.span) ||
        !Number.isSafeInteger(diagnostic.span.start) ||
        !Number.isSafeInteger(diagnostic.span.end) ||
        (diagnostic.span.start as number) < 0 ||
        (diagnostic.span.end as number) < (diagnostic.span.start as number)) {
      throw new TypeError("Invalid parser diagnostic in Shakeflake analysis artifact.");
    }
  }
}

function deepFreezeJson<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreezeJson(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Serializes an artifact as canonical JSON with a SHA-256 integrity digest.
 * The digest detects accidental changes; it is not a signature or proof of origin.
 */
export async function serializeAnalysisArtifact(artifact: AnalysisArtifact): Promise<string> {
  assertAnalysisArtifact(artifact);
  const { fingerprintDatasetContent, canonicalizeDatasetContent } = await import("@shakeflake/data");
  const payload = JSON.parse(canonicalizeDatasetContent(artifact)) as AnalysisArtifact;
  const integrity = await fingerprintDatasetContent(payload);
  const envelope: SerializedAnalysisArtifact = {
    format: "shakeflake-analysis-artifact",
    formatVersion: 1,
    payload,
    integrity
  };
  return canonicalizeDatasetContent(envelope);
}

/**
 * Parses and validates a serialized artifact, including its envelope digest and
 * the source-input digest. This validates structure and accidental integrity,
 * but does not authenticate the producer or guarantee execution replay.
 */
export async function deserializeAnalysisArtifact(serialized: string): Promise<AnalysisArtifact> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    throw new TypeError("Serialized Shakeflake analysis artifact is not valid JSON.");
  }
  if (!isPlainRecord(parsed) ||
      parsed.format !== "shakeflake-analysis-artifact" ||
      parsed.formatVersion !== 1 ||
      typeof parsed.integrity !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(parsed.integrity) ||
      !("payload" in parsed)) {
    throw new TypeError("Unsupported or invalid Shakeflake analysis artifact envelope.");
  }
  assertAnalysisArtifact(parsed.payload);
  const { fingerprintDatasetContent } = await import("@shakeflake/data");
  const actualIntegrity = await fingerprintDatasetContent(parsed.payload);
  if (actualIntegrity !== parsed.integrity) {
    throw new Error("Shakeflake analysis artifact integrity check failed.");
  }
  const expectedInputDigest = await fingerprintDatasetContent({
    source: parsed.payload.record.input.source,
    notation: parsed.payload.record.parser.notation,
    options: parsed.payload.record.parser.options
  });
  if (expectedInputDigest !== parsed.payload.record.input.sha256) {
    throw new Error("Shakeflake analysis artifact input digest does not match its recorded input.");
  }
  return deepFreezeJson(parsed.payload as AnalysisArtifact);
}

export interface AnalysisContextInput {
  readonly inventory: InventoryDatabase;
  readonly phoneticDatabase?: import("@shakeflake/data").PhoneticAnnotationDatabase;
  readonly diacriticDatabase?: import("@shakeflake/data").DiacriticDatabase;
  readonly sources?: readonly DataSource[];
  readonly systems?: readonly InventorySystem[];
}

export interface AnalysisDatasetManifest {
  readonly identity: import("@shakeflake/data").DatasetIdentity | null;
  readonly recordCount: number;
}

export interface AnalysisContextManifest {
  readonly schemaVersion: 1;
  readonly identityCoverage: "complete" | "partial";
  readonly inventory: AnalysisDatasetManifest;
  readonly phonetics: AnalysisDatasetManifest | null;
  readonly diacritics: AnalysisDatasetManifest | null;
  readonly unicode: {
    readonly unicodeVersion: string;
    readonly sourceUrl: string;
    readonly sha256: string | null;
    readonly dataset: import("@shakeflake/data").DatasetIdentity | null;
    readonly recordCount: number;
    readonly rangeCount: number;
  } | null;
  readonly systems: readonly InventorySystem[] | null;
  readonly sourceIds: readonly string[] | null;
  readonly contentFingerprints: {
    readonly inventory: string | null;
    readonly phonetics: string | null;
    readonly diacritics: string | null;
    readonly unicode: string | null;
  };
}

export interface AnalysisContext {
  readonly manifest: AnalysisContextManifest;
  readonly inventory: InventoryDatabase;
  readonly phoneticDatabase: import("@shakeflake/data").PhoneticAnnotationDatabase | null;
  readonly diacriticDatabase: import("@shakeflake/data").DiacriticDatabase | null;
  readonly sources: readonly DataSource[] | null;
  readonly defaultSystems: readonly InventorySystem[] | null;
  resolveMatches(expression: PhoneticExpression, systems?: readonly InventorySystem[]): InventorySequenceMatch[];
  resolveDetailed(expression: PhoneticExpression, systems?: readonly InventorySystem[]): DetailedInventorySequenceMatch[];
  resolveEnriched(expression: PhoneticExpression, systems?: readonly InventorySystem[]): EnrichedInventorySequenceMatch[];
  createReproducibilityManifest(): Promise<AnalysisContextManifest>;
}

/**
 * Creates a reusable facade over databases that have already passed their
 * respective constructors' validation. The context does not mutate or rebuild
 * those databases, infer missing facts, or upgrade provenance verification.
 */
export function createAnalysisContext(input: AnalysisContextInput): AnalysisContext {
  if (input.phoneticDatabase && input.phoneticDatabase.inventory !== input.inventory) {
    throw new Error("Phonetic annotation database was built against a different inventory database instance.");
  }
  if (input.diacriticDatabase && input.diacriticDatabase.inventory !== input.inventory) {
    throw new Error("Diacritic database was built against a different inventory database instance.");
  }

  const sources = input.sources === undefined ? null : Object.freeze(input.sources.map(source => Object.freeze({ ...source })));
  if (sources) {
    const ids = new Set<string>();
    for (const source of sources) {
      if (ids.has(source.id)) throw new Error(`Duplicate analysis source ID: ${source.id}`);
      ids.add(source.id);
    }
    const assertCompatibleRegistry = (databaseSources: readonly DataSource[], label: string) => {
      for (const registered of databaseSources) {
        const supplied = sources.find(source => source.id === registered.id);
        if (supplied && (supplied.title !== registered.title ||
            supplied.url !== registered.url ||
            supplied.kind !== registered.kind ||
            supplied.version !== registered.version ||
            supplied.accessedAt !== registered.accessedAt)) {
          throw new Error(`${label} source registry conflicts with analysis context for source ID: ${registered.id}`);
        }
      }
    };
    if (input.phoneticDatabase) assertCompatibleRegistry(input.phoneticDatabase.sources, "Phonetic annotation");
    if (input.diacriticDatabase) assertCompatibleRegistry(input.diacriticDatabase.sources, "Diacritic");
  }
  const defaultSystems = input.systems === undefined
    ? null
    : Object.freeze([...new Set(input.systems)]);
  const resolveSystems = (systems?: readonly InventorySystem[]) =>
    systems === undefined ? defaultSystems ?? undefined : systems;
  const unicodeDatabase = input.inventory.unicodeDatabase;
  const baseManifest = {
    schemaVersion: 1 as const,
    identityCoverage: input.inventory.dataset &&
      (!input.phoneticDatabase || input.phoneticDatabase.dataset) &&
      (!input.diacriticDatabase || input.diacriticDatabase.dataset) &&
      (!unicodeDatabase || unicodeDatabase.dataset)
      ? "complete" as const : "partial" as const,
    inventory: Object.freeze({ identity: input.inventory.dataset, recordCount: input.inventory.entryCount }),
    phonetics: input.phoneticDatabase
      ? Object.freeze({ identity: input.phoneticDatabase.dataset, recordCount: input.phoneticDatabase.annotationCount })
      : null,
    diacritics: input.diacriticDatabase
      ? Object.freeze({ identity: input.diacriticDatabase.dataset, recordCount: input.diacriticDatabase.interpretationCount })
      : null,
    unicode: unicodeDatabase ? Object.freeze({
      unicodeVersion: unicodeDatabase.unicodeVersion,
      sourceUrl: unicodeDatabase.sourceUrl,
      sha256: unicodeDatabase.sha256,
      dataset: unicodeDatabase.dataset,
      recordCount: unicodeDatabase.recordCount,
      rangeCount: unicodeDatabase.rangeCount
    }) : null,
    systems: defaultSystems,
    sourceIds: sources ? Object.freeze(sources.map(source => source.id).sort()) : null
  };
  const manifest: AnalysisContextManifest = Object.freeze({
    ...baseManifest,
    contentFingerprints: Object.freeze({ inventory: null, phonetics: null, diacritics: null, unicode: null })
  });
  const createReproducibilityManifest = async (): Promise<AnalysisContextManifest> => {
    const [inventoryFingerprint, phoneticFingerprint, diacriticFingerprint, unicodeFingerprint] = await Promise.all([
      input.inventory.fingerprint(),
      input.phoneticDatabase?.fingerprint() ?? Promise.resolve(null),
      input.diacriticDatabase?.fingerprint() ?? Promise.resolve(null),
      unicodeDatabase?.fingerprint() ?? Promise.resolve(null)
    ]);
    return Object.freeze({
      ...baseManifest,
      contentFingerprints: Object.freeze({
        inventory: inventoryFingerprint,
        phonetics: phoneticFingerprint,
        diacritics: diacriticFingerprint,
        unicode: unicodeFingerprint
      })
    });
  };

  return Object.freeze({
    manifest,
    createReproducibilityManifest,
    inventory: input.inventory,
    phoneticDatabase: input.phoneticDatabase ?? null,
    diacriticDatabase: input.diacriticDatabase ?? null,
    sources,
    defaultSystems,
    resolveMatches(expression: PhoneticExpression, systems?: readonly InventorySystem[]) {
      return resolveInventoryMatches(expression, input.inventory, resolveSystems(systems));
    },
    resolveDetailed(expression: PhoneticExpression, systems?: readonly InventorySystem[]) {
      return resolveInventoryMatchesDetailed(
        expression, input.inventory, input.phoneticDatabase, resolveSystems(systems)
      );
    },
    resolveEnriched(expression: PhoneticExpression, systems?: readonly InventorySystem[]) {
      return resolveInventoryMatchesEnriched(expression, input.inventory, {
        ...(input.phoneticDatabase ? { phoneticDatabase: input.phoneticDatabase } : {}),
        ...(input.diacriticDatabase ? { diacriticDatabase: input.diacriticDatabase } : {}),
        ...(sources ? { sources } : {}),
        ...(resolveSystems(systems) ? { systems: resolveSystems(systems)! } : {})
      });
    }
  });
}

export { signAnalysisArtifact, verifySignedAnalysisArtifact } from "./signature.js";
export type { SignedAnalysisArtifact, AnalysisArtifactSignatureVerification } from "./signature.js";

export { createArtifactVerificationReport } from "./verification-report.js";
export type {
  ArtifactVerificationReport,
  ArtifactSignatureEvidence,
  ArtifactSourceEvidenceReport,
  CreateArtifactVerificationReportOptions,
  SignatureTrustState
} from "./verification-report.js";


export { serializeArtifactVerificationReport, deserializeArtifactVerificationReport } from "./verification-report-serialization.js";

export {
  signArtifactVerificationReport,
  verifySignedArtifactVerificationReport
} from "./verification-report-signature.js";
export type {
  SignedArtifactVerificationReport,
  VerificationReportSignatureVerification
} from "./verification-report-signature.js";

export {
  createVerificationKeyRegistry,
  evaluateVerificationKeyTrust,
  verifySignedArtifactVerificationReportWithRegistry
} from "./key-registry.js";
export type {
  VerificationKeyRecordInput,
  VerificationKeyRecord,
  VerificationKeyRegistry,
  VerificationTrustPolicy,
  KeyTrustEvaluation,
  RegistrySignatureVerification,
  RegistryKeyTrust,
  VerificationKeyPurpose,
  KeyRegistryEvent,
  KeyRegistryHistoryVerification,
  SignedVerificationKeyRegistryCheckpoint,
  RegistryCheckpointVerification
} from "./key-registry.js";

export {
  serializeVerificationKeyRegistry,
  deserializeVerificationKeyRegistry,
  rotateVerificationKey,
  revokeVerificationKey,
  verifyVerificationKeyRegistryHistory,
  createVerificationKeyRegistryCheckpoint,
  verifyVerificationKeyRegistryCheckpoint
} from "./key-registry.js";

export {
  serializeVerificationKeyRegistryCheckpoint,
  deserializeVerificationKeyRegistryCheckpoint
} from "./key-registry.js";

export { verifyVerificationKeyRegistryCheckpointChain, verifyVerificationKeyRegistryCheckpointChainWithRegistry, verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots } from "./key-registry.js";
export { createVerificationKeyRegistryAuditLog, appendVerificationKeyRegistryAuditLog, serializeVerificationKeyRegistryAuditLog, deserializeVerificationKeyRegistryAuditLog, verifyVerificationKeyRegistryAuditLog, createVerificationKeyRegistryAuditLogWithRegistry, appendVerificationKeyRegistryAuditLogWithRegistry, appendVerificationKeyRegistryAuditLogWithRegistryCAS, verifyVerificationKeyRegistryAuditLogWithRegistry, RegistryAuditHeadConflictError, createRegistryAuditHeadReceipt, verifyRegistryAuditHeadReceiptChain, verifyRegistryAuditHeadReceiptsAgainstLog, serializeRegistryAuditHeadReceipt, deserializeRegistryAuditHeadReceipt } from "./key-registry.js";
export type { RegistryCheckpointChainVerification, RegistryCheckpointAuthorityChainVerification, RegistryCheckpointSnapshotChainVerification, VerificationKeyRegistryAuditLog, VerificationKeyRegistryAuditEntry, VerificationKeyRegistryAuditLogVerification } from "./key-registry.js";
