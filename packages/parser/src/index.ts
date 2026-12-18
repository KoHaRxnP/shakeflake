import type {
  BoundaryToken,
  PhoneticExpression,
  PhoneticSegment,
  PhoneticToken
} from "@shakeflake/core";
import { splitGraphemes, isCombiningMark } from "@shakeflake/core";

export interface ParseOptions {
  /** Explicitly identify the notation; no automatic extIPA inference is attempted. */
  readonly notation?: "ipa" | "extipa" | "unknown";
  /** Require matching square or slash delimiters. Defaults to false. */
  readonly requireDelimiters?: boolean;
}

const BOUNDARIES = new Set([".", "ˈ", "ˌ", "|", "‖", " ", "\t", "\n", "\r"]);
const OPEN_TO_CLOSE: Record<string, string> = { "[": "]", "/": "/", "⟨": "⟩" };

function makeSegment(raw: string): PhoneticSegment {
  const scalars = Array.from(raw);
  const baseScalars: string[] = [];
  const diacritics: { text: string; codePoints: number[] }[] = [];

  for (const scalar of scalars) {
    if (isCombiningMark(scalar) && baseScalars.length > 0) {
      const previous = diacritics[diacritics.length - 1];
      if (previous && previous.text.startsWith(baseScalars.join(""))) {
        previous.text += scalar;
        previous.codePoints.push(scalar.codePointAt(0)!);
      } else {
        diacritics.push({
          text: scalar,
          codePoints: [scalar.codePointAt(0)!]
        });
      }
    } else {
      baseScalars.push(scalar);
    }
  }

  // Preserve the grapheme as a single unit. The base/mark split is a
  // structural convenience, not a claim about phonetic interpretation.
  const base = baseScalars.join("");
  return {
    kind: "segment",
    base,
    diacritics,
    raw
  };
}

export function parse(
  source: string,
  options: ParseOptions = {}
): PhoneticExpression {
  const graphemes = splitGraphemes(source);
  let open: string | null = null;
  let close: string | null = null;
  let body = source;

  const first = graphemes[0];
  const last = graphemes[graphemes.length - 1];
  if (first && last && OPEN_TO_CLOSE[first] === last) {
    open = first;
    close = last;
    body = graphemes.slice(1, -1).join("");
  } else if (options.requireDelimiters) {
    throw new SyntaxError("Expected a matching transcription delimiter pair.");
  }

  const tokens: PhoneticToken[] = [];
  for (const grapheme of splitGraphemes(body)) {
    if (BOUNDARIES.has(grapheme)) {
      const token: BoundaryToken = { kind: "boundary", value: grapheme, raw: grapheme };
      tokens.push(token);
    } else {
      tokens.push(makeSegment(grapheme));
    }
  }

  return {
    notation: options.notation ?? "unknown",
    delimiters: open && close ? { open, close } : null,
    tokens,
    source
  };
}

export function serialize(expression: PhoneticExpression): string {
  return expression.source;
}
