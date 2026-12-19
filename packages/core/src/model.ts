export type Diacritic = {
  readonly text: string;
  readonly codePoints: readonly number[];
  readonly combiningClass?: number;
};

export interface PhoneticSegment {
  readonly kind: "segment";
  readonly base: string;
  readonly diacritics: readonly Diacritic[];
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
}

export interface TieBarClusterSyntaxNode {
  readonly kind: "tie-bar-cluster";
  readonly startTokenIndex: number;
  readonly endTokenIndex: number;
  readonly members: readonly TokenSyntaxNode[];
  readonly raw: string;
}

export interface ToneSymbolRunSyntaxNode {
  readonly kind: "tone-symbol-run";
  readonly startTokenIndex: number;
  readonly endTokenIndex: number;
  readonly members: readonly TokenSyntaxNode[];
  readonly raw: string;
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
}

export type PhoneticToken = PhoneticSegment | BoundaryToken | StructuralToken | UnknownToken;

export interface PhoneticExpression {
  readonly notation: "ipa" | "extipa" | "unknown";
  readonly delimiters: { readonly open: string; readonly close: string } | null;
  readonly tokens: readonly PhoneticToken[];
  readonly relations: readonly PhoneticRelation[];
  readonly groups: readonly PhoneticGroup[];
  readonly syntax: PhoneticSyntaxTree;
  readonly source: string;
}
