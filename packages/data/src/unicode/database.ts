import type { UnicodeCharacterRecord, UnicodeDataRange } from "./types.js";
import type { DatasetIdentity } from "../provenance.js";
import { validateDatasetIdentity } from "../provenance.js";
import { fingerprintDatasetContent } from "../fingerprint.js";

export interface UnicodeDatabaseInput {
  readonly records: readonly UnicodeCharacterRecord[];
  readonly dataset?: DatasetIdentity;
  readonly ranges?: readonly UnicodeDataRange[];
  readonly unicodeVersion: string;
  readonly sourceUrl: string;
  readonly sha256?: string;
}

export type UnicodeCodePointResolution =
  | { readonly status: "record"; readonly codePoint: number; readonly record: UnicodeCharacterRecord }
  | { readonly status: "range"; readonly codePoint: number; readonly range: UnicodeDataRange }
  | { readonly status: "missing"; readonly codePoint: number };

export interface UnicodeDatabase {
  readonly dataset: DatasetIdentity | null;
  readonly unicodeVersion: string;
  readonly sourceUrl: string;
  readonly sha256: string | null;
  readonly recordCount: number;
  readonly rangeCount: number;
  fingerprint(): Promise<string>;
  getByCodePoint(codePoint: number): UnicodeCharacterRecord | null;
  getRangeByCodePoint(codePoint: number): UnicodeDataRange | null;
  resolveCodePoint(codePoint: number): UnicodeCodePointResolution;
  findByName(name: string): UnicodeCharacterRecord | null;
  findByGeneralCategory(category: string): readonly UnicodeCharacterRecord[];
  findByCanonicalCombiningClass(value: number): readonly UnicodeCharacterRecord[];
  hasCodePoint(codePoint: number): boolean;
}

function assertCodePoint(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0x10ffff) {
    throw new RangeError(`Invalid Unicode code point: ${value}`);
  }
}

function normalizeName(name: string): string {
  const normalized = name.trim().toUpperCase();
  if (normalized.length === 0) throw new TypeError("Unicode character name must not be empty.");
  return normalized;
}

/**
 * Build immutable-query indexes over parsed UCD records. UnicodeData ranges stay
 * compressed; callers can query range membership without eagerly expanding them.
 */
export function createUnicodeDatabase(input: UnicodeDatabaseInput): UnicodeDatabase {
  const dataset = validateDatasetIdentity(input.dataset);
  if (!/^\d+\.\d+\.\d+$/.test(input.unicodeVersion)) {
    throw new TypeError("unicodeVersion must be an explicit semantic version such as 16.0.0.");
  }
  if (input.sourceUrl.trim() === "") throw new TypeError("sourceUrl must not be empty.");
  if (input.sha256 !== undefined && !/^[0-9a-f]{64}$/i.test(input.sha256)) {
    throw new TypeError("sha256 must contain exactly 64 hexadecimal characters.");
  }

  const records = new Map<number, UnicodeCharacterRecord>();
  const names = new Map<string, UnicodeCharacterRecord>();
  const categories = new Map<string, UnicodeCharacterRecord[]>();
  const combiningClasses = new Map<number, UnicodeCharacterRecord[]>();

  for (const record of input.records) {
    assertCodePoint(record.codePoint);
    if (records.has(record.codePoint)) {
      throw new Error(`Duplicate Unicode code point: U+${record.codePoint.toString(16).toUpperCase()}`);
    }
    const key = normalizeName(record.name);
    if (names.has(key)) throw new Error(`Duplicate Unicode character name: ${key}`);
    const snapshot = Object.freeze({ ...record });
    records.set(record.codePoint, snapshot);
    names.set(key, snapshot);
    const category = categories.get(record.generalCategory) ?? [];
    category.push(record);
    categories.set(record.generalCategory, category);
    const combining = combiningClasses.get(record.canonicalCombiningClass) ?? [];
    combining.push(record);
    combiningClasses.set(record.canonicalCombiningClass, combining);
  }

  const ranges = [...(input.ranges ?? [])].map(range => Object.freeze({
    ...range,
    first: Object.freeze({ ...range.first }),
    last: Object.freeze({ ...range.last })
  })).sort((a, b) => a.startCodePoint - b.startCodePoint);
  let previousEnd = -1;
  for (const range of ranges) {
    assertCodePoint(range.startCodePoint);
    assertCodePoint(range.endCodePoint);
    if (range.startCodePoint > range.endCodePoint) throw new RangeError("Unicode range starts after it ends.");
    if (range.startCodePoint <= previousEnd) throw new Error("UnicodeData ranges overlap.");
    previousEnd = range.endCodePoint;
    for (const codePoint of records.keys()) {
      if (codePoint >= range.startCodePoint && codePoint <= range.endCodePoint) {
        throw new Error("A UnicodeData range overlaps an individual record.");
      }
    }
  }

  const frozenCategories = new Map([...categories].map(([key, value]) => [key, Object.freeze([...value])] as const));
  const frozenCombining = new Map([...combiningClasses].map(([key, value]) => [key, Object.freeze([...value])] as const));

  return Object.freeze({
    dataset,
    unicodeVersion: input.unicodeVersion,
    sourceUrl: input.sourceUrl,
    sha256: input.sha256?.toLowerCase() ?? null,
    recordCount: records.size,
    rangeCount: ranges.length,
    fingerprint() {
      const content = {
        records: [...records.values()].sort((a, b) => a.codePoint - b.codePoint),
        ranges: ranges.map(range => ({
          startCodePoint: range.startCodePoint,
          endCodePoint: range.endCodePoint,
          first: range.first,
          last: range.last
        }))
      };
      return fingerprintDatasetContent(content);
    },
    getByCodePoint(codePoint: number) {
      assertCodePoint(codePoint);
      return records.get(codePoint) ?? null;
    },
    getRangeByCodePoint(codePoint: number) {
      assertCodePoint(codePoint);
      let low = 0;
      let high = ranges.length - 1;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const range = ranges[mid]!;
        if (codePoint < range.startCodePoint) high = mid - 1;
        else if (codePoint > range.endCodePoint) low = mid + 1;
        else return range;
      }
      return null;
    },
    resolveCodePoint(codePoint: number): UnicodeCodePointResolution {
      assertCodePoint(codePoint);
      const record = records.get(codePoint);
      if (record) return Object.freeze({ status: "record" as const, codePoint, record });
      let low = 0;
      let high = ranges.length - 1;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const range = ranges[mid]!;
        if (codePoint < range.startCodePoint) high = mid - 1;
        else if (codePoint > range.endCodePoint) low = mid + 1;
        else return Object.freeze({ status: "range" as const, codePoint, range });
      }
      return Object.freeze({ status: "missing" as const, codePoint });
    },
    findByName(name: string) {
      return names.get(normalizeName(name)) ?? null;
    },
    findByGeneralCategory(category: string) {
      return frozenCategories.get(category) ?? [];
    },
    findByCanonicalCombiningClass(value: number) {
      if (!Number.isInteger(value) || value < 0 || value > 255) {
        throw new RangeError("Canonical combining class must be an integer from 0 to 255.");
      }
      return frozenCombining.get(value) ?? [];
    },
    hasCodePoint(codePoint: number) {
      assertCodePoint(codePoint);
      return records.has(codePoint) || ranges.some(range => codePoint >= range.startCodePoint && codePoint <= range.endCodePoint);
    }
  });
}
