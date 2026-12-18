import type { PhoneticExpression } from "@shakeflake/core";
import { INITIAL_INVENTORY } from "@shakeflake/data";

export interface SegmentAnalysis {
  readonly raw: string;
  readonly inventoryId: string | null;
  readonly known: boolean;
  readonly label?: string;
  readonly system?: string;
}

/**
 * Analyze only facts explicitly present in the reviewed inventory.
 * No articulatory features are guessed from Unicode names or glyph shape.
 */
export function analyze(expression: PhoneticExpression): SegmentAnalysis[] {
  return expression.tokens.map((token) => {
    if (token.kind !== "segment") {
      return { raw: token.raw, inventoryId: null, known: false };
    }

    const entry = INITIAL_INVENTORY.find((candidate) => candidate.sequence === token.raw);
    if (!entry) return { raw: token.raw, inventoryId: null, known: false };

    return {
      raw: token.raw,
      inventoryId: entry.id,
      known: true,
      ...(entry.label ? { label: entry.label } : {}),
      system: entry.system
    };
  });
}
