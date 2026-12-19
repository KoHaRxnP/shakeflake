import type {
  BoundaryToken,
  PhoneticExpression,
  PhoneticGroup,
  PhoneticRelation,
  PhoneticSegment,
  PhoneticSyntaxChild,
  PhoneticSyntaxTree,
  PhoneticToken,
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
const TIE_BARS = new Set(["\u0361", "\u035c"]);
const LENGTH_MARKS = new Set(["ː", "ˑ"]);
const TONE_SYMBOLS = new Set(["˥", "˦", "˧", "˨", "˩"]);
const STRESS_MARKS = new Set(["ˈ", "ˌ"]);

function structuralToken(value: string, role: StructuralToken["role"]): StructuralToken {
  return {
    kind: "structural",
    role,
    value,
    codePoints: Array.from(value, (scalar) => scalar.codePointAt(0)!),
    raw: value
  };
}

function makeSegment(raw: string): PhoneticSegment {
  const baseScalars: string[] = [];
  const diacritics: { text: string; codePoints: number[] }[] = [];

  for (const scalar of raw) {
    if (isCombiningMark(scalar) && baseScalars.length > 0) {
      const previous = diacritics[diacritics.length - 1];
      if (previous) {
        previous.text += scalar;
        previous.codePoints.push(scalar.codePointAt(0)!);
      } else {
        diacritics.push({ text: scalar, codePoints: [scalar.codePointAt(0)!] });
      }
    } else {
      baseScalars.push(scalar);
    }
  }

  return { kind: "segment", base: baseScalars.join(""), diacritics, raw };
}

function tokenize(body: string): PhoneticToken[] {
  const tokens: PhoneticToken[] = [];
  let segment = "";

  const flushSegment = () => {
    if (segment.length > 0) {
      tokens.push(makeSegment(segment));
      segment = "";
    }
  };

  for (const { character } of toUnicodeScalars(body)) {
    if (TIE_BARS.has(character)) {
      flushSegment();
      tokens.push(structuralToken(character, "tie-bar"));
    } else if (LENGTH_MARKS.has(character)) {
      flushSegment();
      tokens.push(structuralToken(character, "length-mark"));
    } else if (TONE_SYMBOLS.has(character)) {
      flushSegment();
      tokens.push(structuralToken(character, "tone-symbol"));
    } else if (STRESS_MARKS.has(character)) {
      flushSegment();
      tokens.push(structuralToken(character, "stress-mark"));
    } else if (BOUNDARIES.has(character)) {
      flushSegment();
      const token: BoundaryToken = { kind: "boundary", value: character, raw: character };
      tokens.push(token);
    } else {
      segment += character;
    }
  }

  flushSegment();
  return tokens;
}

function tokenNode(tokens: readonly PhoneticToken[], tokenIndex: number): TokenSyntaxNode {
  return { kind: "token", tokenIndex, raw: tokens[tokenIndex].raw };
}

function deriveSyntaxTree(tokens: readonly PhoneticToken[], raw: string): PhoneticSyntaxTree {
  const children: PhoneticSyntaxChild[] = [];
  let index = 0;

  while (index < tokens.length) {
    const first = tokens[index];
    if (first.kind === "segment") {
      const members: TokenSyntaxNode[] = [tokenNode(tokens, index)];
      let cursor = index;

      while (
        cursor + 2 < tokens.length &&
        tokens[cursor + 1].kind === "structural" &&
        tokens[cursor + 1].role === "tie-bar" &&
        tokens[cursor + 2].kind === "segment"
      ) {
        members.push(tokenNode(tokens, cursor + 1), tokenNode(tokens, cursor + 2));
        cursor += 2;
      }

      if (members.length > 1) {
        children.push({
          kind: "tie-bar-cluster",
          startTokenIndex: index,
          endTokenIndex: cursor,
          members,
          raw: members.map((member) => member.raw).join("")
        });
        index = cursor + 1;
        continue;
      }
    }

    if (first.kind === "structural" && first.role === "tone-symbol") {
      let end = index;
      while (
        end + 1 < tokens.length &&
        tokens[end + 1].kind === "structural" &&
        tokens[end + 1].role === "tone-symbol"
      ) end += 1;

      if (end > index) {
        const members = Array.from({ length: end - index + 1 }, (_, offset) =>
          tokenNode(tokens, index + offset)
        );
        children.push({
          kind: "tone-symbol-run",
          startTokenIndex: index,
          endTokenIndex: end,
          members,
          raw: members.map((member) => member.raw).join("")
        });
        index = end + 1;
        continue;
      }
    }

    children.push(tokenNode(tokens, index));
    index += 1;
  }

  return { kind: "sequence", children, raw };
}

function deriveRelations(tokens: readonly PhoneticToken[]): PhoneticRelation[] {
  const relations: PhoneticRelation[] = [];
  for (let index = 1; index < tokens.length - 1; index += 1) {
    const token = tokens[index];
    if (
      token.kind === "structural" &&
      token.role === "tie-bar" &&
      tokens[index - 1].kind === "segment" &&
      tokens[index + 1].kind === "segment"
    ) {
      relations.push({
        kind: "tie-bar-connects",
        leftTokenIndex: index - 1,
        rightTokenIndex: index + 1,
        marker: token.value,
        raw: tokens[index - 1].raw + token.raw + tokens[index + 1].raw
      });
    }
  }
  return relations;
}

function deriveGroups(tokens: readonly PhoneticToken[]): PhoneticGroup[] {
  const groups: PhoneticGroup[] = [];
  let start = -1;

  const closeGroup = (end: number) => {
    if (start >= 0 && end > start) {
      groups.push({
        kind: "tone-symbol-run",
        startTokenIndex: start,
        endTokenIndex: end,
        raw: tokens.slice(start, end + 1).map((token) => token.raw).join("")
      });
    }
    start = -1;
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const isTone = token.kind === "structural" && token.role === "tone-symbol";
    if (isTone) {
      if (start < 0) start = index;
    } else if (start >= 0) {
      closeGroup(index - 1);
    }
  }
  if (start >= 0) closeGroup(tokens.length - 1);
  return groups;
}

export function parse(source: string, options: ParseOptions = {}): PhoneticExpression {
  const scalars = Array.from(source);
  let open: string | null = null;
  let close: string | null = null;
  let body = source;

  if (scalars.length >= 2 && OPEN_TO_CLOSE[scalars[0]] === scalars[scalars.length - 1]) {
    open = scalars[0];
    close = scalars[scalars.length - 1];
    body = scalars.slice(1, -1).join("");
  } else if (options.requireDelimiters) {
    throw new SyntaxError("Expected a matching transcription delimiter pair.");
  }

  const tokens = tokenize(body);
  return {
    notation: options.notation ?? "unknown",
    delimiters: open && close ? { open, close } : null,
    tokens,
    relations: deriveRelations(tokens),
    groups: deriveGroups(tokens),
    syntax: deriveSyntaxTree(tokens, body),
    source
  };
}

export function serialize(expression: PhoneticExpression): string {
  return expression.source;
}
