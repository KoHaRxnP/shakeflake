import type { Provenance } from "../provenance.js";

export type InventorySystem = "ipa" | "extipa" | "shared" | "unclassified";

export interface InventoryEntry {
  /** Stable Shakeflake identifier; not a Unicode name. */
  readonly id: string;
  /** Exact Unicode sequence represented by this entry. */
  readonly sequence: string;
  readonly system: InventorySystem;
  readonly kind: "base-symbol" | "diacritic" | "suprasegmental" | "other";
  /** Human-readable label only when supported by the cited source. */
  readonly label?: string;
  readonly codePoints: readonly number[];
  readonly provenance: Provenance;
}

export function codePointsOf(value: string): number[] {
  return Array.from(value, (character) => character.codePointAt(0)!);
}
