import type { PhoneticExpression, SourceSpan } from "@shakeflake/core";
import { INITIAL_INVENTORY } from "@shakeflake/data";
import type { InventoryDatabase, InventoryEntry, InventorySystem } from "@shakeflake/data";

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
    for (let end = start; end < tokens.length; end += 1) {
      const token = tokens[end]!;
      if (end > start && tokens[end - 1]!.span.end !== token.span.start) break;
      sequence += token.raw;
      if (Array.from(sequence).length > database.maxSequenceCodePoints) break;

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
