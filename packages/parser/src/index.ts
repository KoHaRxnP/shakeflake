import type {
  BoundaryToken,
  PhoneticExpression,
  PhoneticSegment,
  PhoneticToken,
  StructuralToken
} from "@shakeflake/core";
import { isCombiningMark, toUnicodeScalars } from "@shakeflake/core";

export interface ParseOptions {
  /** Explicitly identify the notation; no automatic extIPA inference is attempted. */
  readonly notation?: "ipa" | "extipa" | "unknown";
  /** Require matching square or slash delimiters. Defaults to false. */
  readonly requireDelimiters?: boolean;
}

const BOUNDARIES = new Set([".", "|", "‖", " ", "\t", "\n", "\r"]);
const OPEN_TO_CLOSE: Record<string, string> = { "[": "]", "/": "/", "⟨": "⟩" };
const TIE_BARS = new Set(["\u0361", "\u035c"]);
const LENGTH_MARKS = new Set(["ː", "ˑ"]);
const STRESS_MARKS = new Set(["ˈ", "ˌ"]);

function structuralToken(
  value: string,
  role: StructuralToken["role"]
): StructuralToken {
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
    } else if (/^[˥˦˧˨˩]$/u.test(character)) {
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

export function parse(
  source: string,
  options: ParseOptions = {}
): PhoneticExpression {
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

  return {
    notation: options.notation ?? "unknown",
    delimiters: open && close ? { open, close } : null,
    tokens: tokenize(body),
    source
  };
}

export function serialize(expression: PhoneticExpression): string {
  return expression.source;
}
