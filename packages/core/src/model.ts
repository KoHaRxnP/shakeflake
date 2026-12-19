export type Diacritic = {
  readonly text: string;
  readonly codePoints: readonly number[];
  readonly combiningClass?: number;
};

export interface PhoneticSegment {
  readonly kind: "segment";
  /** Base/grapheme text as it appeared in the source. */
  readonly base: string;
  /** Attached marks, retained in source order. */
  readonly diacritics: readonly Diacritic[];
  /** Exact source slice for lossless serialization. */
  readonly raw: string;
}

export interface BoundaryToken {
  readonly kind: "boundary";
  readonly value: string;
  readonly raw: string;
}

/** Lexical classification only; it does not assert phonetic meaning. */
export interface StructuralToken {
  readonly kind: "structural";
  readonly role: "tie-bar" | "length-mark" | "tone-symbol" | "stress-mark";
  readonly value: string;
  readonly codePoints: readonly number[];
  readonly raw: string;
}

export interface UnknownToken {
  readonly kind: "unknown";
  readonly value: string;
  readonly raw: string;
}

/** A relationship inferred only from explicit notation syntax. */
export interface PhoneticRelation {
  readonly kind: "tie-bar-connects";
  readonly leftTokenIndex: number;
  readonly rightTokenIndex: number;
  readonly marker: string;
  readonly raw: string;
}

/** A lexical run, not a phonological contour interpretation. */
export interface PhoneticGroup {
  readonly kind: "tone-symbol-run";
  readonly startTokenIndex: number;
  readonly endTokenIndex: number;
  readonly raw: string;
}

export type PhoneticToken = PhoneticSegment | BoundaryToken | StructuralToken | UnknownToken;

export interface PhoneticExpression {
  readonly notation: "ipa" | "extipa" | "unknown";
  readonly delimiters: { readonly open: string; readonly close: string } | null;
  readonly tokens: readonly PhoneticToken[];
  /** Explicit relations expressed by structural markers in the source. */
  readonly relations: readonly PhoneticRelation[];
  /** Consecutive lexical symbol runs; no phonetic interpretation is implied. */
  readonly groups: readonly PhoneticGroup[];
  readonly source: string;
}
