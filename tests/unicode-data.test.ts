import { describe, expect, it } from "vitest";
import { parseUnicodeDataRecord, parseUnicodeDataFile } from "../packages/data/src/unicode/index.js";

describe("UnicodeData parser", () => {
  it("parses the Unicode fields without assigning phonetic meaning", () => {
    const record = parseUnicodeDataRecord("006E;LATIN SMALL LETTER N;Ll;0;L;;;;;N;;;;");
    expect(record.codePoint).toBe(0x006e);
    expect(record.generalCategory).toBe("Ll");
    expect(record.canonicalCombiningClass).toBe(0);
    expect(record.name).toBe("LATIN SMALL LETTER N");
    expect(record.simpleUppercaseMapping).toBeNull();
  });

  it("preserves First/Last ranges as ranges instead of expanding them", () => {
    const input = [
      "3400;<CJK Ideograph Extension A, First>;Lo;0;L;;;;;N;;;;",
      "4DBF;<CJK Ideograph Extension A, Last>;Lo;0;L;;;;;N;;;;"
    ].join("\n");
    const parsed = parseUnicodeDataFile(input);
    expect(parsed.records).toHaveLength(0);
    expect(parsed.ranges).toHaveLength(1);
    expect(parsed.ranges[0]?.startCodePoint).toBe(0x3400);
    expect(parsed.ranges[0]?.endCodePoint).toBe(0x4dbf);
  });

  it("rejects malformed records", () => {
    expect(() => parseUnicodeDataRecord("006E;LATIN SMALL LETTER N")).toThrow(/15 fields/);
  });
});
