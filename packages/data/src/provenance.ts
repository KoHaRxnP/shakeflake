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


/** Integrity evidence for bytes actually acquired from a source. */
export interface SourceSnapshotEvidence {
  readonly sourceId: string;
  readonly sourceUrl: string;
  readonly retrievedAt: string;
  readonly mediaType: string | null;
  readonly byteLength: number;
  /** Digest of the acquired bytes, always present when created by the factory. */
  readonly actualSha256: string;
  /** Independently supplied expected digest; never inferred from the acquired bytes. */
  readonly expectedSha256: string | null;
  readonly integrityStatus: "not-checked" | "matched" | "mismatched";
  readonly etag?: string;
  readonly lastModified?: string;
}

export interface CreateSourceSnapshotEvidenceOptions {
  readonly source: DataSource;
  readonly bytes: Uint8Array;
  readonly retrievedAt?: string;
  readonly mediaType?: string | null;
  readonly expectedSha256?: string;
  readonly etag?: string;
  readonly lastModified?: string;
}

/** Hashes the exact acquired bytes; this is distinct from semantic dataset fingerprints. */
export async function createSourceSnapshotEvidence(
  options: CreateSourceSnapshotEvidenceOptions
): Promise<SourceSnapshotEvidence> {
  if (!(options.bytes instanceof Uint8Array)) throw new TypeError("Source bytes must be a Uint8Array.");
  const retrievedAt = options.retrievedAt ?? new Date().toISOString();
  if (!isStrictIsoDateTime(retrievedAt)) throw new TypeError("retrievedAt must be an ISO 8601 date-time.");
  const actualSha256 = await sha256Bytes(options.bytes);
  const expectedSha256 = options.expectedSha256?.toLowerCase() ?? null;
  if (expectedSha256 !== null && !/^[0-9a-f]{64}$/.test(expectedSha256)) {
    throw new TypeError("Expected SHA-256 must be 64 hexadecimal characters.");
  }
  return Object.freeze({
    sourceId: requireNonEmpty(options.source.id, "source.id"),
    sourceUrl: validateSourceUrl(options.source.url),
    retrievedAt: new Date(retrievedAt).toISOString(),
    mediaType: options.mediaType ?? null,
    byteLength: options.bytes.byteLength,
    actualSha256,
    expectedSha256,
    integrityStatus: expectedSha256 === null ? "not-checked" : actualSha256 === expectedSha256 ? "matched" : "mismatched",
    ...(options.etag ? { etag: options.etag } : {}),
    ...(options.lastModified ? { lastModified: options.lastModified } : {})
  });
}

export interface ContentReview {
  readonly sourceId: string;
  readonly recordId: string;
  readonly locator: string;
  readonly status: "not-reviewed" | "supported" | "contradicted" | "inconclusive";
  readonly method: string | null;
  readonly reviewer: string | null;
  readonly reviewedAt: string | null;
  readonly note?: string;
}

/** Creates an explicit record-to-source review; no review status is inferred from source registration. */
export function createContentReview(review: ContentReview): ContentReview {
  requireNonEmpty(review.sourceId, "review.sourceId");
  requireNonEmpty(review.recordId, "review.recordId");
  requireNonEmpty(review.locator, "review.locator");
  if (!["not-reviewed", "supported", "contradicted", "inconclusive"].includes(review.status)) {
    throw new TypeError("Invalid content review status.");
  }
  if (review.status === "not-reviewed") {
    if (review.method !== null || review.reviewer !== null || review.reviewedAt !== null) {
      throw new TypeError("A not-reviewed record cannot claim reviewer, method, or review time.");
    }
  } else {
    requireNonEmpty(review.method, "review.method");
    requireNonEmpty(review.reviewer, "review.reviewer");
    if (typeof review.reviewedAt !== "string" || !isStrictIsoDateTime(review.reviewedAt)) {
      throw new TypeError("Reviewed content requires an ISO 8601 reviewedAt timestamp.");
    }
  }
  return Object.freeze({ ...review, reviewedAt: review.reviewedAt === null ? null : new Date(review.reviewedAt).toISOString() });
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto SHA-256 is unavailable in this runtime.");
  const input = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  input.set(bytes);
  const digest = await subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${field} must be a non-empty string.`);
  return value;
}

function validateSourceUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new TypeError("Source URL must be an absolute HTTPS URL."); }
  if (url.protocol !== "https:") throw new TypeError("Source URL must use HTTPS.");
  return url.toString();
}

function isStrictIsoDateTime(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value));
}
