import type { PhoneticExpression } from "@shakeflake/core";
import { INITIAL_INVENTORY } from "@shakeflake/data";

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

/**
 * Look up records without inferring phonetic facts. Consumers must inspect
 * provenanceStatus before relying on labels or classifications.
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
