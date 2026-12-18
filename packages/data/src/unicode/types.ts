/** A parsed record from UnicodeData.txt. These are Unicode facts, not IPA claims. */
export interface UnicodeCharacterRecord {
  readonly codePoint: number;
  readonly name: string;
  readonly generalCategory: string;
  readonly canonicalCombiningClass: number;
  readonly bidiClass: string;
  readonly decompositionMapping: string | null;
  readonly decimalDigitValue: string | null;
  readonly digitValue: string | null;
  readonly numericValue: string | null;
  readonly bidiMirrored: boolean;
  readonly unicode1Name: string | null;
  readonly isoComment: string | null;
  readonly simpleUppercaseMapping: number | null;
  readonly simpleLowercaseMapping: number | null;
  readonly simpleTitlecaseMapping: number | null;
}

export interface UnicodeDataRange {
  readonly first: UnicodeCharacterRecord;
  readonly last: UnicodeCharacterRecord;
  readonly startCodePoint: number;
  readonly endCodePoint: number;
}
