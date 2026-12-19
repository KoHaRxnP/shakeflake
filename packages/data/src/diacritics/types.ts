import type { Provenance } from "../provenance.js";

export type DiacriticTargetScope =
  | "segment"
  | "segment-feature"
  | "sequence"
  | "unspecified";

export type DiacriticOperation = "adds" | "changes" | "marks" | "removes" | "other";

export interface DiacriticInterpretation {
  readonly id: string;
  readonly inventoryEntryId: string;
  readonly targetScope: DiacriticTargetScope;
  readonly operation: DiacriticOperation;
  readonly meaning: string;
  readonly provenance: Provenance;
}

/**
 * An attachment records an explicitly selected interpretation at a segment
 * position. Until a source-backed phonetic segmentation layer exists, the\n * index refers to the parser's provisional lexical atom, not a phoneme claim.\n * It is an annotation/plan, not an instruction to mutate features.
 */
export interface DiacriticAttachment {
  readonly id: string;
  readonly segmentIndex: number;
  readonly inventoryEntryId: string;
  readonly interpretationId: string;
  /** Source order is retained; no universal phonetic ordering is implied. */
  readonly order: number;
}

/** Explicitly curated relationship between two interpretation definitions. */
export interface DiacriticCompositionConstraint {
  readonly id: string;
  readonly leftInterpretationId: string;
  readonly rightInterpretationId: string;
  readonly relation: "may-co-occur" | "incompatible" | "left-before-right";
  readonly provenance: Provenance;
}
