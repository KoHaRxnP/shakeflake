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

/**
 * A recognized piece of notation syntax. The role is lexical only and does
 * not assert a phonetic interpretation or validate the surrounding sequence.
 */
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

export type PhoneticToken = PhoneticSegment | BoundaryToken | StructuralToken | UnknownToken;

export interface PhoneticExpression {
  readonly notation: "ipa" | "extipa" | "unknown";
  readonly delimiters: { readonly open: string; readonly close: string } | null;
  readonly tokens: readonly PhoneticToken[];
  readonly source: string;
}
