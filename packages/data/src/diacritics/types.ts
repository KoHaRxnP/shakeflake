import type { Provenance } from "../provenance.js";

/** The scope is an explicit phonetic claim, not a Unicode property. */
export type DiacriticTargetScope =
  | "segment"
  | "segment-feature"
  | "sequence"
  | "unspecified";

/** Broad operation labels; detailed interpretation remains source-backed text. */
export type DiacriticOperation =
  | "adds"
  | "changes"
  | "marks"
  | "removes"
  | "other";

export interface DiacriticInterpretation {
  readonly id: string;
  /** Inventory entry whose literal sequence represents the diacritic. */
  readonly inventoryEntryId: string;
  readonly targetScope: DiacriticTargetScope;
  readonly operation: DiacriticOperation;
  /** Human-readable interpretation transcribed or summarized from the source. */
  readonly meaning: string;
  readonly provenance: Provenance;
}
