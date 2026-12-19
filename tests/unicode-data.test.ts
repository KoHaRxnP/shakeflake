import { describe, expect, it } from "vitest";
import { createUnicodeDatabase, parseUnicodeDataRecord, parseUnicodeDataFile } from "../packages/data/src/unicode/index.js";

const record = (line: string) => parseUnicodeDataRecord(line);

describe("UnicodeData parser", () => {
  it("parses the Unicode fields without assigning phonetic meaning", () => {
    const parsed = record("006E;LATIN SMALL LETTER N;Ll;0;L;;;;;N;;;;;");
    expect(parsed.codePoint).toBe(0x006e);
    expect(parsed.generalCategory).toBe("Ll");
    expect(parsed.canonicalCombiningClass).toBe(0);
    expect(parsed.name).toBe("LATIN SMALL LETTER N");
    expect(parsed.simpleUppercaseMapping).toBeNull();
  });

  it("preserves First/Last ranges as ranges instead of expanding them", () => {
    const input = [
      "3400;<CJK Ideograph Extension A, First>;Lo;0;L;;;;;N;;;;;",
      "4DBF;<CJK Ideograph Extension A, Last>;Lo;0;L;;;;;N;;;;;"
    ].join("\n");
    const parsed = parseUnicodeDataFile(input);
    expect(parsed.records).toHaveLength(0);
    expect(parsed.ranges).toHaveLength(1);
    expect(parsed.ranges[0]?.startCodePoint).toBe(0x3400);
    expect(parsed.ranges[0]?.endCodePoint).toBe(0x4dbf);
  });

  it("rejects malformed records", () => {
    expect(() => record("006E;LATIN SMALL LETTER N")).toThrow(/15 fields/);
  });
});

describe("Unicode database indexes", () => {
  const n = record("006E;LATIN SMALL LETTER N;Ll;0;L;;;;;N;;;;;");
  const acute = record("0301;COMBINING ACUTE ACCENT;Mn;230;NSM;;;;;N;;;;;");
  const rangeInput = parseUnicodeDataFile([
    "3400;<CJK Ideograph Extension A, First>;Lo;0;L;;;;;N;;;;;",
    "4DBF;<CJK Ideograph Extension A, Last>;Lo;0;L;;;;;N;;;;;"
  ].join("\n"));
  const db = createUnicodeDatabase({
    records: [n, acute],
    ranges: rangeInput.ranges,
    unicodeVersion: "16.0.0",
    sourceUrl: "https://www.unicode.org/Public/16.0.0/ucd/UnicodeData.txt"
  });

  it("looks up individual records by code point and normalized name", () => {
    expect(db.getByCodePoint(0x6e)?.name).toBe("LATIN SMALL LETTER N");
    expect(db.findByName(" latin small letter n ")?.codePoint).toBe(0x6e);
    expect(db.findByName("missing")).toBeNull();
  });

  it("indexes general categories and combining classes", () => {
    expect(db.findByGeneralCategory("Mn").map(item => item.codePoint)).toEqual([0x301]);
    expect(db.findByCanonicalCombiningClass(230).map(item => item.codePoint)).toEqual([0x301]);
    expect(db.findByGeneralCategory("Zzzz")).toEqual([]);
  });

  it("queries compressed ranges without expanding them", () => {
    expect(db.hasCodePoint(0x3400)).toBe(true);
    expect(db.getRangeByCodePoint(0x4dbf)?.startCodePoint).toBe(0x3400);
    expect(db.hasCodePoint(0x4dc0)).toBe(false);
    expect(db.recordCount).toBe(2);
    expect(db.rangeCount).toBe(1);
  });

  it("distinguishes exact records, compressed range membership, and missing code points", () => {
    expect(db.resolveCodePoint(0x6e)).toMatchObject({ status: "record", codePoint: 0x6e });
    expect(db.resolveCodePoint(0x3401)).toMatchObject({
      status: "range", codePoint: 0x3401,
      range: { startCodePoint: 0x3400, endCodePoint: 0x4dbf }
    });
    expect(db.resolveCodePoint(0x4dc0)).toEqual({ status: "missing", codePoint: 0x4dc0 });
  });

  it("rejects duplicate code points, names, and overlapping ranges", () => {
    expect(() => createUnicodeDatabase({
      records: [n, n], unicodeVersion: "16.0.0", sourceUrl: "source"
    })).toThrow(/Duplicate Unicode code point/);
    expect(() => createUnicodeDatabase({
      records: [n, { ...n, codePoint: 0x110 }],
      unicodeVersion: "16.0.0", sourceUrl: "source"
    })).toThrow(/Duplicate Unicode character name/);
    const range = rangeInput.ranges[0]!;
    expect(() => createUnicodeDatabase({
      records: [], ranges: [range, range], unicodeVersion: "16.0.0", sourceUrl: "source"
    })).toThrow(/ranges overlap/);
  });

  it("fingerprints canonical Unicode records and ranges", async () => {
    const reordered = createUnicodeDatabase({
      records: [acute, n],
      ranges: rangeInput.ranges,
      unicodeVersion: "16.0.0",
      sourceUrl: "https://www.unicode.org/Public/16.0.0/ucd/UnicodeData.txt"
    });
    expect(await db.fingerprint()).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await db.fingerprint()).toBe(await reordered.fingerprint());
  });

  it("rejects invalid query values", () => {
    expect(() => db.getByCodePoint(-1)).toThrow(RangeError);
    expect(() => db.findByCanonicalCombiningClass(256)).toThrow(RangeError);
  });
});
