import type { Provenance } from "../provenance.js";

export type PhoneticSegmentClass = "consonant" | "vowel" | "other";

export type ConsonantPlace =
  | "bilabial" | "labiodental" | "linguolabial" | "dental" | "alveolar"
  | "postalveolar" | "retroflex" | "palatal" | "velar" | "uvular"
  | "pharyngeal" | "epiglottal" | "glottal" | "labial-velar"
  | "labial-palatal";

export type ConsonantManner =
  | "plosive" | "nasal" | "trill" | "tap-or-flap" | "fricative"
  | "lateral-fricative" | "approximant" | "lateral-approximant";

export type Phonation =
  | "voiceless" | "voiced" | "breathy-voiced" | "creaky-voiced"
  | "other" | "unspecified";

export type VowelHeight =
  | "close" | "near-close" | "close-mid" | "mid" | "open-mid"
  | "near-open" | "open";

export type VowelBackness = "front" | "near-front" | "central" | "near-back" | "back";
export type LipRounding = "rounded" | "unrounded" | "unspecified";

/** Partial, source-backed articulatory description; omitted fields remain unknown. */
export interface ConsonantDescription {
  readonly class: "consonant";
  readonly place?: ConsonantPlace;
  readonly manner?: ConsonantManner;
  readonly phonation?: Phonation;
  readonly airstream?: "pulmonic" | "glottalic-egressive" | "glottalic-ingressive" | "lingual-ingressive";
  readonly lateral?: boolean;
}

export interface VowelDescription {
  readonly class: "vowel";
  readonly height?: VowelHeight;
  readonly backness?: VowelBackness;
  readonly rounding?: LipRounding;
  readonly phonation?: Phonation;
}

export interface OtherDescription {
  readonly class: "other";
  /** A controlled project category is intentionally not assumed here. */
  readonly note?: string;
}

export type PhoneticDescription =
  | ConsonantDescription
  | VowelDescription
  | OtherDescription;

export interface PhoneticAnnotation {
  readonly id: string;
  readonly inventoryEntryId: string;
  readonly description: PhoneticDescription;
  readonly provenance: Provenance;
}
