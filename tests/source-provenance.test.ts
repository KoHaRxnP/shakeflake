import { describe, expect, it } from "vitest";
import {
  SOURCES,
  createContentReview,
  createSourceSnapshotEvidence
} from "../packages/data/src/index.js";

describe("source provenance evidence", () => {
  it("hashes acquired raw bytes and does not claim integrity without an expected digest", async () => {
    const bytes = new TextEncoder().encode("source snapshot");
    const evidence = await createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes,
      retrievedAt: "2026-12-19T10:00:00.000Z",
      mediaType: "text/plain"
    });
    expect(evidence.actualSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(evidence.byteLength).toBe(bytes.byteLength);
    expect(evidence.expectedSha256).toBeNull();
    expect(evidence.integrityStatus).toBe("not-checked");
    expect(Object.isFrozen(evidence)).toBe(true);
  });

  it("distinguishes matching and mismatching independently supplied digests", async () => {
    const bytes = new TextEncoder().encode("snapshot");
    const digest = "sha256";
    const actual = await createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes
    });
    const matched = await createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes,
      expectedSha256: actual.actualSha256
    });
    const mismatched = await createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes,
      expectedSha256: "0".repeat(64)
    });
    expect(matched.integrityStatus).toBe("matched");
    expect(mismatched.integrityStatus).toBe("mismatched");
    expect(digest).toBe("sha256");
  });

  it("requires reviewed evidence fields before recording a content assessment", () => {
    expect(createContentReview({
      sourceId: "ipa-chart",
      recordId: "ipa.p",
      locator: "Consonants chart / Pulmonic consonants",
      status: "not-reviewed",
      method: null,
      reviewer: null,
      reviewedAt: null
    }).status).toBe("not-reviewed");

    expect(createContentReview({
      sourceId: "ipa-chart",
      recordId: "ipa.p",
      locator: "Consonants chart / Pulmonic consonants",
      status: "supported",
      method: "manual comparison against official chart",
      reviewer: "maintainer",
      reviewedAt: "2026-12-19T10:00:00Z"
    }).status).toBe("supported");

    expect(() => createContentReview({
      sourceId: "ipa-chart",
      recordId: "ipa.p",
      locator: "chart",
      status: "supported",
      method: null,
      reviewer: null,
      reviewedAt: null
    })).toThrow(/non-empty/);
  });

  it("rejects invalid timestamps, insecure source URLs, and malformed expected digests", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    await expect(createSourceSnapshotEvidence({
      source: { ...SOURCES[0]!, url: "http://example.com" },
      bytes
    })).rejects.toThrow(/HTTPS/);
    await expect(createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes,
      expectedSha256: "not-a-digest"
    })).rejects.toThrow(/64 hexadecimal/);
    await expect(createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes,
      retrievedAt: "yesterday"
    })).rejects.toThrow(/ISO 8601/);
  });
});
