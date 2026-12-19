import { describe, expect, it } from "vitest";
import {
  canonicalizeDatasetContent,
  fingerprintDatasetContent
} from "../packages/data/src/fingerprint.js";

describe("dataset content fingerprints", () => {
  it("canonicalizes object keys recursively while preserving array order", () => {
    expect(canonicalizeDatasetContent({ b: 2, a: { z: 1, y: 0 } }))
      .toBe(canonicalizeDatasetContent({ a: { y: 0, z: 1 }, b: 2 }));
    expect(canonicalizeDatasetContent({ values: [1, 2] }))
      .not.toBe(canonicalizeDatasetContent({ values: [2, 1] }));
  });

  it("produces a SHA-256 digest and changes when semantic content changes", async () => {
    const first = await fingerprintDatasetContent({ id: "x", sequence: "t" });
    const same = await fingerprintDatasetContent({ sequence: "t", id: "x" });
    const changed = await fingerprintDatasetContent({ id: "x", sequence: "d" });
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first).toBe(same);
    expect(first).not.toBe(changed);
  });

  it("rejects non-JSON values and cycles", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalizeDatasetContent({ value: undefined })).toThrow(/undefined/);
    expect(() => canonicalizeDatasetContent(cyclic)).toThrow(/cycles/);
    expect(() => canonicalizeDatasetContent({ value: Number.NaN })).toThrow(/non-finite/);
  });
});
