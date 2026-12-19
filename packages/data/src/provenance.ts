export type SourceKind = "official-ipa" | "unicode" | "publication" | "project";

/** Caller-assigned identity for a concrete, versioned dataset snapshot. */
export interface DatasetIdentity {
  readonly id: string;
  readonly version: string;
  readonly schemaVersion: string;
}

export function validateDatasetIdentity(identity: DatasetIdentity | undefined): DatasetIdentity | null {
  if (identity === undefined) return null;
  for (const [field, value] of Object.entries(identity)) {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new TypeError(`Dataset identity ${field} must be a non-empty string.`);
    }
  }
  return Object.freeze({ id: identity.id, version: identity.version, schemaVersion: identity.schemaVersion });
}

export interface DataSource {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly kind: SourceKind;
  readonly version?: string;
  readonly accessedAt?: string;
}

export interface Provenance {
  readonly sourceIds: readonly string[];
  readonly locator?: string;
  readonly status: "verified" | "partially-verified" | "unverified";
  readonly note?: string;
}

/**
 * Source registry. A source being registered does not mean every data item
 * derived from it has been reviewed; each entry has its own provenance.
 */
export const SOURCES: readonly DataSource[] = [
  {
    id: "ipa-chart",
    title: "International Phonetic Alphabet (revised to 2020)",
    url: "https://www.internationalphoneticassociation.org/content/ipa-chart",
    kind: "official-ipa",
    version: "2020"
  },
  {
    id: "unicode-ucd",
    title: "Unicode Character Database",
    url: "https://www.unicode.org/Public/UCD/latest/ucd/",
    kind: "unicode"
  }
] as const;
