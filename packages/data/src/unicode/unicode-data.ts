import type { UnicodeCharacterRecord, UnicodeDataRange } from "./types.js";

function parseCodePoint(value: string, field: string): number {
  if (!/^[0-9A-F]{4,6}$/i.test(value)) {
    throw new SyntaxError(`Invalid Unicode code point in ${field}: ${value}`);
  }
  const codePoint = Number.parseInt(value, 16);
  if (codePoint > 0x10ffff) {
    throw new RangeError(`Outside the Unicode code point range: ${value}`);
  }
  return codePoint;
}

function optionalCodePoint(value: string): number | null {
  return value === "" ? null : parseCodePoint(value, "mapping");
}

/** Parse one UnicodeData.txt record (exactly 15 semicolon-separated fields). */
export function parseUnicodeDataRecord(line: string): UnicodeCharacterRecord {
  const fields = line.split(";");
  if (fields.length !== 15) {
    throw new SyntaxError(`UnicodeData record must have 15 fields; received ${fields.length}.`);
  }
  const codePoint = parseCodePoint(fields[0]!, "code point");
  const combiningClass = Number(fields[3]);
  if (!Number.isInteger(combiningClass) || combiningClass < 0 || combiningClass > 255) {
    throw new SyntaxError(`Invalid canonical combining class: ${fields[3]}`);
  }
  if (fields[9] !== "Y" && fields[9] !== "N") {
    throw new SyntaxError(`Invalid Bidi_Mirrored value: ${fields[9]}`);
  }
  return {
    codePoint,
    name: fields[1]!,
    generalCategory: fields[2]!,
    canonicalCombiningClass: combiningClass,
    bidiClass: fields[4]!,
    decompositionMapping: fields[5] || null,
    decimalDigitValue: fields[6] || null,
    digitValue: fields[7] || null,
    numericValue: fields[8] || null,
    bidiMirrored: fields[9] === "Y",
    unicode1Name: fields[10] || null,
    isoComment: fields[11] || null,
    simpleUppercaseMapping: optionalCodePoint(fields[12]!),
    simpleLowercaseMapping: optionalCodePoint(fields[13]!),
    simpleTitlecaseMapping: optionalCodePoint(fields[14]!)
  };
}

/**
 * Parse UnicodeData.txt while preserving First/Last range records as ranges.
 * It deliberately does not expand ranges or infer phonetic/IPA membership.
 */
export function parseUnicodeDataFile(input: string): {
  readonly records: readonly UnicodeCharacterRecord[];
  readonly ranges: readonly UnicodeDataRange[];
} {
  const records: UnicodeCharacterRecord[] = [];
  const ranges: UnicodeDataRange[] = [];
  let pendingFirst: UnicodeCharacterRecord | null = null;

  for (const [index, rawLine] of input.split(/\r?\n/).entries()) {
    if (rawLine === "") continue;
    let record: UnicodeCharacterRecord;
    try {
      record = parseUnicodeDataRecord(rawLine);
    } catch (error) {
      throw new SyntaxError(`UnicodeData.txt line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const firstMatch = /^<(.+), First>$/.exec(record.name);
    const lastMatch = /^<(.+), Last>$/.exec(record.name);
    if (firstMatch) {
      if (pendingFirst) throw new SyntaxError("Nested UnicodeData First range record.");
      pendingFirst = record;
      continue;
    }
    if (lastMatch) {
      const pendingRangeName = pendingFirst ? /^<(.+), First>$/.exec(pendingFirst.name)?.[1] : null;
      if (!pendingFirst || pendingRangeName !== lastMatch[1]) {
        throw new SyntaxError("UnicodeData Last range record has no matching First record.");
      }
      if (record.codePoint < pendingFirst.codePoint) {
        throw new SyntaxError("UnicodeData range ends before it starts.");
      }
      ranges.push({
        first: pendingFirst,
        last: record,
        startCodePoint: pendingFirst.codePoint,
        endCodePoint: record.codePoint
      });
      pendingFirst = null;
      continue;
    }
    if (pendingFirst) throw new SyntaxError("UnicodeData range was not closed by a matching Last record.");
    records.push(record);
  }

  if (pendingFirst) throw new SyntaxError("UnicodeData file ended before a range's Last record.");
  return { records, ranges };
}
