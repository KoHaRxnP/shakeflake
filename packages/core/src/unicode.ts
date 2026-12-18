export interface UnicodeScalar {
  readonly character: string;
  readonly codePoint: number;
  readonly hex: string;
}

/** Iterate Unicode scalar values (not UTF-16 code units). */
export function toUnicodeScalars(input: string): UnicodeScalar[] {
  return Array.from(input, (character) => {
    const codePoint = character.codePointAt(0)!;
    return {
      character,
      codePoint,
      hex: codePoint.toString(16).toUpperCase().padStart(4, "0")
    };
  });
}

/**
 * Return a normalized copy. This function never mutates or replaces the
 * caller's original source; callers must choose a normalization form.
 */
export function normalizeUnicode(
  input: string,
  form: "NFC" | "NFD" | "NFKC" | "NFKD"
): string {
  return input.normalize(form);
}

export function isCombiningMark(character: string): boolean {
  return /^\p{M}$/u.test(character);
}

/** Segment extended grapheme clusters when Intl.Segmenter is available. */
export function splitGraphemes(input: string): string[] {
  if (typeof Intl.Segmenter === "undefined") {
    // Conservative fallback: preserve combining marks with the preceding
    // scalar. Full UAX #29 segmentation requires Intl.Segmenter or a polyfill.
    const result: string[] = [];
    for (const scalar of input) {
      if (isCombiningMark(scalar) && result.length > 0) {
        result[result.length - 1] += scalar;
      } else {
        result.push(scalar);
      }
    }
    return result;
  }

  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return Array.from(segmenter.segment(input), (part) => part.segment);
}
