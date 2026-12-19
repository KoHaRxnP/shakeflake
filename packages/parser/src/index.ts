import type {
  BoundaryToken,
  ParseDiagnostic,
  OrphanCombiningMarkToken,
  PhoneticExpression,
  PhoneticGroup,
  PhoneticRelation,
  LexicalAtom,
  PhoneticSyntaxChild,
  PhoneticSyntaxTree,
  PhoneticToken,
  SourceSpan,
  StructuralToken,
  TokenSyntaxNode
} from "@shakeflake/core";
import { isCombiningMark, toUnicodeScalars } from "@shakeflake/core";

export interface ParseOptions {
  readonly notation?: "ipa" | "extipa" | "unknown";
  readonly requireDelimiters?: boolean;
}

const BOUNDARIES = new Set([".", "|", "‖", " ", "\t", "\n", "\r"]);
const OPEN_TO_CLOSE: Record<string, string> = { "[": "]", "/": "/", "⟨": "⟩" };
const CLOSE_TO_OPEN: Record<string, string> = { "]": "[", "/": "/", "⟩": "⟨" };
const TIE_BARS = new Set(["\u0361", "\u035c"]);
const LENGTH_MARKS = new Set(["ː", "ˑ"]);
const TONE_SYMBOLS = new Set(["˥", "˦", "˧", "˨", "˩"]);
const STRESS_MARKS = new Set(["ˈ", "ˌ"]);

function structuralToken(value: string, role: StructuralToken["role"], span: SourceSpan): StructuralToken {
  return {
    kind: "structural", role, value,
    codePoints: Array.from(value, (scalar) => scalar.codePointAt(0)!),
    raw: value, span
  };
}

function makeLexicalAtom(raw: string, span: SourceSpan): LexicalAtom {
  const baseScalars: string[] = [];
  const diacritics: { text: string; codePoints: number[] }[] = [];
  for (const scalar of raw) {
    if (isCombiningMark(scalar) && baseScalars.length > 0) {
      diacritics.push({ text: scalar, codePoints: [scalar.codePointAt(0)!] });
    } else baseScalars.push(scalar);
  }
  const base = baseScalars.join("");
  return {
    kind: "lexical-atom", base, baseCodePoint: base.codePointAt(0)!,
    diacritics, raw, span
  };
}

function tokenize(body: string, bodyOffset: number): PhoneticToken[] {
  const tokens: PhoneticToken[] = [];
  let segment = "";
  let segmentStart = 0;
  let segmentEnd = 0;
  let offset = 0;
  const flushSegment = () => {
    if (segment.length > 0) {
      tokens.push(makeLexicalAtom(segment, { start: bodyOffset + segmentStart, end: bodyOffset + segmentEnd }));
      segment = "";
    }
  };

  for (const { character } of toUnicodeScalars(body)) {
    const start = offset;
    offset += character.length;
    const span = { start: bodyOffset + start, end: bodyOffset + offset };
    if (TIE_BARS.has(character)) {
      flushSegment();
      tokens.push(structuralToken(character, "tie-bar", span));
    } else if (LENGTH_MARKS.has(character)) {
      flushSegment();
      tokens.push(structuralToken(character, "length-mark", span));
    } else if (TONE_SYMBOLS.has(character)) {
      flushSegment();
      tokens.push(structuralToken(character, "tone-symbol", span));
    } else if (STRESS_MARKS.has(character)) {
      flushSegment();
      tokens.push(structuralToken(character, "stress-mark", span));
    } else if (BOUNDARIES.has(character)) {
      flushSegment();
      const token: BoundaryToken = { kind: "boundary", value: character, raw: character, span };
      tokens.push(token);
    } else if (isCombiningMark(character)) {
      if (segment.length > 0) {
        segment += character;
        segmentEnd = offset;
      } else {
        const orphan: OrphanCombiningMarkToken = {
          kind: "orphan-combining-mark",
          value: character,
          codePoints: [character.codePointAt(0)!],
          raw: character,
          span
        };
        tokens.push(orphan);
      }
    } else {
      flushSegment();
      segmentStart = start;
      segment = character;
      segmentEnd = offset;
    }
  }
  flushSegment();
  return tokens;
}

function tokenNode(tokens: readonly PhoneticToken[], tokenIndex: number): TokenSyntaxNode {
  const token = tokens[tokenIndex]!;
  return { kind: "token", tokenIndex, raw: token.raw, span: token.span };
}

function deriveSyntaxTree(tokens: readonly PhoneticToken[], raw: string, bodyOffset: number): PhoneticSyntaxTree {
  const children: PhoneticSyntaxChild[] = [];
  let index = 0;
  while (index < tokens.length) {
    const first = tokens[index]!;
    if (first.kind === "lexical-atom") {
      const members: TokenSyntaxNode[] = [tokenNode(tokens, index)];
      let cursor = index;
      while (cursor + 2 < tokens.length) {
        const marker = tokens[cursor + 1]!;
        const right = tokens[cursor + 2]!;
        if (marker.kind !== "structural" || marker.role !== "tie-bar" || right.kind !== "lexical-atom") break;
        members.push(tokenNode(tokens, cursor + 1), tokenNode(tokens, cursor + 2));
        cursor += 2;
      }
      if (members.length > 1) {
        children.push({
          kind: "tie-bar-cluster", startTokenIndex: index, endTokenIndex: cursor, members,
          raw: members.map((member) => member.raw).join(""),
          span: { start: members[0]!.span.start, end: members[members.length - 1]!.span.end }
        });
        index = cursor + 1;
        continue;
      }
    }
    if (first.kind === "structural" && first.role === "tone-symbol") {
      let end = index;
      while (end + 1 < tokens.length) {
        const next = tokens[end + 1]!;
        if (next.kind !== "structural" || next.role !== "tone-symbol") break;
        end += 1;
      }
      if (end > index) {
        const members = Array.from({ length: end - index + 1 }, (_, offset) => tokenNode(tokens, index + offset));
        children.push({
          kind: "tone-symbol-run", startTokenIndex: index, endTokenIndex: end, members,
          raw: members.map((member) => member.raw).join(""),
          span: { start: members[0]!.span.start, end: members[members.length - 1]!.span.end }
        });
        index = end + 1;
        continue;
      }
    }
    children.push(tokenNode(tokens, index));
    index += 1;
  }
  return { kind: "sequence", children, raw, span: { start: bodyOffset, end: bodyOffset + raw.length } };
}

function deriveRelations(tokens: readonly PhoneticToken[]): PhoneticRelation[] {
  const relations: PhoneticRelation[] = [];
  for (let index = 1; index < tokens.length - 1; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "structural" && token.role === "tie-bar" &&
        tokens[index - 1]!.kind === "lexical-atom" && tokens[index + 1]!.kind === "lexical-atom") {
      relations.push({
        kind: "tie-bar-connects", leftTokenIndex: index - 1, rightTokenIndex: index + 1,
        marker: token.value, raw: tokens[index - 1]!.raw + token.raw + tokens[index + 1]!.raw
      });
    }
  }
  return relations;
}

function deriveGroups(tokens: readonly PhoneticToken[]): PhoneticGroup[] {
  const groups: PhoneticGroup[] = [];
  let start = -1;
  const closeGroup = (end: number) => {
    if (start >= 0 && end > start) groups.push({
      kind: "tone-symbol-run", startTokenIndex: start, endTokenIndex: end,
      raw: tokens.slice(start, end + 1).map((token) => token.raw).join("")
    });
    start = -1;
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "structural" && token.role === "tone-symbol") {
      if (start < 0) start = index;
    } else if (start >= 0) closeGroup(index - 1);
  }
  if (start >= 0) closeGroup(tokens.length - 1);
  return groups;
}

export function parse(source: string, options: ParseOptions = {}): PhoneticExpression {
  const scalars = Array.from(source);
  let open: string | null = null;
  let close: string | null = null;
  let body = source;
  let bodyOffset = 0;
  const diagnostics: ParseDiagnostic[] = [];
  const first = scalars[0] ?? "";
  const last = scalars[scalars.length - 1] ?? "";

  if (scalars.length >= 2 && OPEN_TO_CLOSE[first] === last) {
    open = first;
    close = last;
    body = scalars.slice(1, -1).join("");
    bodyOffset = first.length;
  } else {
    if (options.requireDelimiters) throw new SyntaxError("Expected a matching transcription delimiter pair.");
    if (first && OPEN_TO_CLOSE[first]) {
      diagnostics.push({
        code: "UNMATCHED_OPEN_DELIMITER", severity: "warning",
        message: `Opening delimiter "${first}" has no matching closing delimiter.`,
        span: { start: 0, end: first.length }
      });
    }
    if (last && CLOSE_TO_OPEN[last]) {
      const start = source.length - last.length;
      diagnostics.push({
        code: "UNMATCHED_CLOSE_DELIMITER", severity: "warning",
        message: `Closing delimiter "${last}" has no matching opening delimiter.`,
        span: { start, end: source.length }
      });
    }
  }

  const tokens = tokenize(body, bodyOffset);
  tokens.forEach((token, index) => {
    if (token.kind === "orphan-combining-mark") {
      diagnostics.push({
        code: "ORPHAN_COMBINING_MARK", severity: "warning",
        message: "Combining mark has no preceding lexical atom in the current token stream.",
        span: token.span
      });
      return;
    }
    if (token.kind !== "structural" || token.role !== "tie-bar") return;
    if (index === 0 || index + 1 >= tokens.length ||
        tokens[index - 1]!.kind !== "lexical-atom" || tokens[index + 1]!.kind !== "lexical-atom") {
      diagnostics.push({
        code: "DANGLING_TIE_BAR", severity: "warning",
        message: "Tie bar is not positioned between two lexical atoms in the current structural model.",
        span: token.span
      });
    }
  });

  return {
    notation: options.notation ?? "unknown",
    delimiters: open && close ? { open, close } : null,
    tokens, relations: deriveRelations(tokens), groups: deriveGroups(tokens),
    syntax: deriveSyntaxTree(tokens, body, bodyOffset), diagnostics, source
  };
}

export function serialize(expression: PhoneticExpression): string {
  return expression.source;
}
