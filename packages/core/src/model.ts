export interface SourceSpan {
  /** Half-open offsets in the original JavaScript string, measured in UTF-16 code units. */
  readonly start: number;
  readonly end: number;
}

export interface ParseDiagnostic {
  readonly code: "DANGLING_TIE_BAR" | "ORPHAN_COMBINING_MARK" | "UNMATCHED_OPEN_DELIMITER" | "UNMATCHED_CLOSE_DELIMITER";
  readonly severity: "warning" | "error";
  readonly message: string;
  readonly span: SourceSpan;
}

export type Diacritic = {
  readonly text: string;
  readonly codePoints: readonly number[];
  readonly combiningClass?: number;
};

/**
 * Provisional lexical atom: one non-combining base scalar plus following
 * Unicode combining marks. This is not a claim about phonological segment
 * boundaries or about the phonetic meaning of attached marks.
 */
export interface LexicalAtom {
  readonly kind: "lexical-atom";
  readonly base: string;
  /** Unicode scalar value of `base`; not a phonetic classification. */
  readonly baseCodePoint: number;
  readonly diacritics: readonly Diacritic[];
  readonly raw: string;
  readonly span: SourceSpan;
}

/** @deprecated Use LexicalAtom; this token does not assert phonetic segmentation. */
export type PhoneticSegment = LexicalAtom;

/** A combining mark that has no preceding lexical atom in the current stream. */
export interface OrphanCombiningMarkToken {
  readonly kind: "orphan-combining-mark";
  readonly value: string;
  readonly codePoints: readonly number[];
  readonly raw: string;
  readonly span: SourceSpan;
}

export interface BoundaryToken {
  readonly kind: "boundary";
  readonly value: string;
  readonly raw: string;
  readonly span: SourceSpan;
}

/** Lexical classification only; it does not assert phonetic meaning. */
export interface StructuralToken {
  readonly kind: "structural";
  readonly role: "tie-bar" | "length-mark" | "tone-symbol" | "stress-mark";
  readonly value: string;
  readonly codePoints: readonly number[];
  readonly raw: string;
  readonly span: SourceSpan;
}

export interface UnknownToken {
  readonly kind: "unknown";
  readonly value: string;
  readonly raw: string;
  readonly span: SourceSpan;
}

export interface PhoneticRelation {
  readonly kind: "tie-bar-connects";
  readonly leftTokenIndex: number;
  readonly rightTokenIndex: number;
  readonly marker: string;
  readonly raw: string;
}

export interface PhoneticGroup {
  readonly kind: "tone-symbol-run";
  readonly startTokenIndex: number;
  readonly endTokenIndex: number;
  readonly raw: string;
}

export interface TokenSyntaxNode {
  readonly kind: "token";
  readonly tokenIndex: number;
  readonly raw: string;
  readonly span: SourceSpan;
}

export interface TieBarClusterSyntaxNode {
  readonly kind: "tie-bar-cluster";
  readonly startTokenIndex: number;
  readonly endTokenIndex: number;
  readonly members: readonly TokenSyntaxNode[];
  readonly raw: string;
  readonly span: SourceSpan;
}

export interface ToneSymbolRunSyntaxNode {
  readonly kind: "tone-symbol-run";
  readonly startTokenIndex: number;
  readonly endTokenIndex: number;
  readonly members: readonly TokenSyntaxNode[];
  readonly raw: string;
  readonly span: SourceSpan;
}

export type PhoneticSyntaxChild =
  | TokenSyntaxNode
  | TieBarClusterSyntaxNode
  | ToneSymbolRunSyntaxNode;

export interface PhoneticSyntaxTree {
  readonly kind: "sequence";
  readonly children: readonly PhoneticSyntaxChild[];
  /** Exact body text, excluding optional outer delimiters. */
  readonly raw: string;
  readonly span: SourceSpan;
}

export type PhoneticToken = LexicalAtom | OrphanCombiningMarkToken | BoundaryToken | StructuralToken | UnknownToken;

export interface PhoneticExpression {
  readonly notation: "ipa" | "extipa" | "unknown";
  readonly delimiters: { readonly open: string; readonly close: string } | null;
  readonly tokens: readonly PhoneticToken[];
  readonly relations: readonly PhoneticRelation[];
  readonly groups: readonly PhoneticGroup[];
  readonly syntax: PhoneticSyntaxTree;
  readonly diagnostics: readonly ParseDiagnostic[];
  readonly source: string;
}
