import { describe, expect, it } from "vitest";
import { parse } from "../packages/parser/src/index.js";
import { createInventoryDatabase } from "../packages/data/src/inventory/database.js";
import { INITIAL_INVENTORY } from "../packages/data/src/inventory/initial.js";
import { createPhoneticAnnotationDatabase } from "../packages/data/src/phonetics/database.js";
import { SOURCES } from "../packages/data/src/provenance.js";
import type { InventoryEntry } from "../packages/data/src/inventory/types.js";
import { createAnalysisArtifact, createAnalysisContext, createAnalysisRecord, deserializeAnalysisArtifact, deserializeArtifactVerificationReport, resolveInventoryMatches, serializeAnalysisArtifact, serializeArtifactVerificationReport, signArtifactVerificationReport, verifySignedArtifactVerificationReport, verifyAnalysisArtifact } from "../packages/analyzer/src/index.js";

describe("inventory sequence analysis", () => {
  const tiedAffricate: InventoryEntry = {
    ...INITIAL_INVENTORY[0]!,
    id: "test.t-tie-s",
    sequence: "t͡s",
    codePoints: [0x74, 0x0361, 0x73]
  };

  it("resolves a registered multi-token sequence without merging parser tokens", () => {
    const database = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY, tiedAffricate],
      sources: SOURCES
    });
    const expression = parse("t͡s");
    const before = expression.tokens.map(token => token.raw);
    const matches = resolveInventoryMatches(expression, database);

    const tiedMatch = matches.find(match => match.sequence === "t͡s");
    expect(tiedMatch).toBeDefined();
    expect(tiedMatch).toMatchObject({
      sequence: "t͡s",
      startTokenIndex: 0,
      endTokenIndex: 2,
      span: { start: 0, end: 3 },
      status: "resolved",
      candidates: [{ id: "test.t-tie-s" }]
    });
    expect(expression.tokens.map(token => token.raw)).toEqual(before);
  });

  it("returns all overlapping exact matches instead of choosing the longest", () => {
    const short: InventoryEntry = {
      ...INITIAL_INVENTORY[0]!,
      id: "test.t",
      sequence: "t",
      codePoints: [0x74]
    };
    const database = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY, short, tiedAffricate],
      sources: SOURCES
    });
    const matches = resolveInventoryMatches(parse("t͡s"), database);
    expect(matches.map(match => match.sequence)).toContain("t");
    expect(matches.map(match => match.sequence)).toContain("t͡s");
  });

  it("keeps duplicate system membership ambiguous and supports explicit filtering", () => {
    const shared: InventoryEntry = {
      ...tiedAffricate,
      id: "test.shared-t-tie-s",
      system: "shared"
    };
    const database = createInventoryDatabase({
      entries: [tiedAffricate, shared],
      sources: SOURCES
    });
    expect(resolveInventoryMatches(parse("t͡s"), database)[0]?.status).toBe("ambiguous");
    expect(resolveInventoryMatches(parse("t͡s"), database, ["ipa"])[0]?.status).toBe("resolved");
  });

  it("does not match across source gaps or perform normalization", () => {
    const database = createInventoryDatabase({
      entries: [tiedAffricate],
      sources: SOURCES
    });
    expect(resolveInventoryMatches(parse("t͡ s"), database)).toEqual([]);
    expect(resolveInventoryMatches(parse("t͡s"), database)).toHaveLength(1);
    expect(resolveInventoryMatches(parse("t͜s"), database)).toEqual([]);
  });

  it("reuses a validated analysis context and applies explicit system overrides", () => {
    const shared: InventoryEntry = { ...tiedAffricate, id: "test.shared", system: "shared" };
    const database = createInventoryDatabase({ entries: [tiedAffricate, shared], sources: SOURCES });
    const context = createAnalysisContext({
      inventory: database,
      sources: SOURCES,
      systems: ["ipa"]
    });
    const expression = parse("t͡s");
    expect(context.resolveMatches(expression)).toHaveLength(1);
    expect(context.resolveMatches(expression)[0]?.status).toBe("resolved");
    expect(context.resolveMatches(expression, ["shared"])[0]?.candidates[0]?.id).toBe("test.shared");
    expect(context.resolveEnriched(expression)[0]?.candidates[0]?.provenanceResolution).toBe("complete");
    expect(context.inventory).toBe(database);
    expect(Object.isFrozen(context)).toBe(true);
  });

  it("rejects annotation databases bound to another inventory instance", () => {
    const inventory = createInventoryDatabase({ entries: [tiedAffricate], sources: SOURCES });
    const otherInventory = createInventoryDatabase({ entries: [tiedAffricate], sources: SOURCES });
    const phonetics = createPhoneticAnnotationDatabase({
      annotations: [{
        id: "test.annotation",
        inventoryEntryId: tiedAffricate.id,
        description: { class: "consonant", manner: "plosive" },
        provenance: { sourceIds: ["ipa-chart"], status: "unverified" }
      }],
      inventory,
      sources: SOURCES
    });
    expect(() => createAnalysisContext({
      inventory: otherInventory,
      phoneticDatabase: phonetics,
      sources: SOURCES
    })).toThrow(/different inventory database instance/);
    expect(() => createAnalysisContext({
      inventory,
      phoneticDatabase: phonetics,
      sources: [{ ...SOURCES[0]!, url: "https://example.invalid/source" }, SOURCES[1]!]
    })).toThrow(/source registry conflicts/);
    expect(createAnalysisContext({ inventory, phoneticDatabase: phonetics, sources: SOURCES }))
      .toBeDefined();
    const partialRegistryContext = createAnalysisContext({
      inventory, phoneticDatabase: phonetics, sources: []
    });
    expect(partialRegistryContext.resolveEnriched(parse("t͡s"))[0]?.candidates[0]?.provenanceResolution)
      .toBe("incomplete");
  });

  it("rejects duplicate source IDs in an analysis context", () => {
    const database = createInventoryDatabase({ entries: [], sources: SOURCES });
    expect(() => createAnalysisContext({
      inventory: database,
      sources: [SOURCES[0]!, SOURCES[0]!]
    })).toThrow("Duplicate analysis source ID");
  });

  it("exposes a frozen dataset identity manifest without claiming a content hash", () => {
    const database = createInventoryDatabase({
      entries: [tiedAffricate],
      sources: SOURCES,
      dataset: { id: "shakeflake.test-inventory", version: "1.2.0", schemaVersion: "1" }
    });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    expect(context.manifest).toMatchObject({
      schemaVersion: 1,
      identityCoverage: "complete",
      inventory: {
        identity: { id: "shakeflake.test-inventory", version: "1.2.0", schemaVersion: "1" },
        recordCount: 1
      },
      phonetics: null,
      diacritics: null,
      unicode: null,
      sourceIds: ["ipa-chart", "unicode-ucd"]
    });
    expect(Object.isFrozen(context.manifest)).toBe(true);
    expect(Object.isFrozen(context.manifest.inventory.identity)).toBe(true);
  });

  it("fingerprints canonical inventory content independent of entry order", async () => {
    const reversed = createInventoryDatabase({
      entries: [tiedAffricate, ...INITIAL_INVENTORY],
      sources: SOURCES
    });
    const normal = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY, tiedAffricate],
      sources: SOURCES
    });
    expect(await normal.fingerprint()).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await normal.fingerprint()).toBe(await reversed.fingerprint());
  });

  it("records exact input and declared parser configuration with dataset fingerprints", async () => {
    const database = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY],
      sources: SOURCES,
      dataset: { id: "shakeflake.seed-inventory", version: "0.1.0", schemaVersion: "1" }
    });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const expression = parse("/t͡s/", { notation: "ipa" });
    const record = await createAnalysisRecord(context, expression, {
      parserVersion: "0.1.0",
      parseOptions: { notation: "ipa", requireDelimiters: false }
    });
    expect(record.input.source).toBe("/t͡s/");
    expect(record.input.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(record.parser).toMatchObject({
      version: "0.1.0",
      notation: "ipa",
      options: { notation: "ipa", requireDelimiters: false }
    });
    expect(record.datasets.contentFingerprints.inventory).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Object.isFrozen(record)).toBe(true);
    await expect(createAnalysisRecord(context, expression, { parserVersion: " " })).rejects.toThrow(/non-empty/);
  });

  it("creates a versioned analysis artifact with enriched matches and diagnostics", async () => {
    const database = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY],
      sources: SOURCES,
      dataset: { id: "shakeflake.seed-inventory", version: "0.1.0", schemaVersion: "1" }
    });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const expression = parse("p͡", { notation: "ipa" });
    const artifact = await createAnalysisArtifact(context, expression, {
      parserVersion: "0.1.0",
      parseOptions: { notation: "ipa" }
    });
    expect(artifact.schemaVersion).toBe(1);
    expect(artifact.record.input.source).toBe("p͡");
    expect(artifact.result.tokenCount).toBe(expression.tokens.length);
    expect(artifact.result.diagnostics.some(item => item.code === "DANGLING_TIE_BAR")).toBe(true);
    expect(Object.isFrozen(artifact)).toBe(true);
    expect(Object.isFrozen(artifact.result.matches)).toBe(true);
  });

  it("round-trips analysis artifacts through validated canonical JSON", async () => {
    const database = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY],
      sources: SOURCES,
      dataset: { id: "shakeflake.seed-inventory", version: "0.1.0", schemaVersion: "1" }
    });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const artifact = await createAnalysisArtifact(context, parse("p͡", { notation: "ipa" }), {
      parserVersion: "0.1.0",
      parseOptions: { notation: "ipa" }
    });
    const serialized = await serializeAnalysisArtifact(artifact);
    const restored = await deserializeAnalysisArtifact(serialized);
    expect(restored).toEqual(artifact);
    expect(await serializeAnalysisArtifact(restored)).toBe(serialized);
  });

  it("rejects malformed, unsupported, structurally invalid, and modified artifacts", async () => {
    const database = createInventoryDatabase({ entries: [...INITIAL_INVENTORY], sources: SOURCES });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), {
      parserVersion: "0.1.0"
    });
    const serialized = await serializeAnalysisArtifact(artifact);
    await expect(deserializeAnalysisArtifact("{")).rejects.toThrow(/valid JSON/);

    const envelope = JSON.parse(serialized) as Record<string, unknown>;
    await expect(deserializeAnalysisArtifact(JSON.stringify({ ...envelope, formatVersion: 2 })))
      .rejects.toThrow(/Unsupported/);

    await expect(deserializeAnalysisArtifact(JSON.stringify({
      ...envelope,
      payload: { schemaVersion: 1 }
    }))).rejects.toThrow(/structure/);

    const changedPayload = structuredClone(envelope.payload) as {
      record: { input: { source: string } };
    };
    changedPayload.record.input.source = "changed";
    await expect(deserializeAnalysisArtifact(JSON.stringify({
      ...envelope,
      payload: changedPayload
    }))).rejects.toThrow(/integrity check/);
  });

  it("freezes restored artifacts and independently validates the recorded input digest", async () => {
    const { fingerprintDatasetContent } = await import("../packages/data/src/fingerprint.js");
    const database = createInventoryDatabase({ entries: [...INITIAL_INVENTORY], sources: SOURCES });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), {
      parserVersion: "0.1.0"
    });
    const serialized = await serializeAnalysisArtifact(artifact);
    const envelope = JSON.parse(serialized) as {
      payload: { record: { input: { source: string } } };
      integrity: string;
      format: string;
      formatVersion: number;
    };
    envelope.payload.record.input.source = "q";
    envelope.integrity = await fingerprintDatasetContent(envelope.payload);
    const forgedButRehashed = JSON.stringify(envelope);
    await expect(deserializeAnalysisArtifact(forgedButRehashed))
      .rejects.toThrow(/input digest does not match/);

    const restored = await deserializeAnalysisArtifact(serialized);
    expect(Object.isFrozen(restored)).toBe(true);
    expect(Object.isFrozen(restored.record)).toBe(true);
    expect(Object.isFrozen(restored.result.matches)).toBe(true);
  });

  it("reproduces artifacts only when declared runtime and dataset identities match", async () => {
    const database = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY],
      sources: SOURCES,
      dataset: { id: "shakeflake.seed-inventory", version: "0.1.0", schemaVersion: "1" }
    });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const runtime = { analyzerVersion: "0.1.0", coreVersion: "0.1.0", dataVersion: "0.1.0" };
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), {
      parserVersion: "0.1.0",
      runtime
    });
    expect(await verifyAnalysisArtifact(artifact, context, { parserVersion: "0.1.0", runtime }))
      .toEqual({ status: "reproduced", differences: [] });
    expect(await verifyAnalysisArtifact(artifact, context, {
      parserVersion: "0.1.0",
      runtime: { ...runtime, analyzerVersion: "0.2.0" }
    })).toEqual({ status: "incompatible", differences: ["runtime.analyzerVersion"] });
    expect(await verifyAnalysisArtifact(artifact, context, { parserVersion: "0.2.0", runtime }))
      .toEqual({ status: "incompatible", differences: ["parser.version"] });
    const changedDatabase = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY, tiedAffricate],
      sources: SOURCES,
      dataset: { id: "shakeflake.seed-inventory", version: "0.1.0", schemaVersion: "1" }
    });
    const changedContext = createAnalysisContext({ inventory: changedDatabase, sources: SOURCES });
    expect(await verifyAnalysisArtifact(artifact, changedContext, { parserVersion: "0.1.0", runtime }))
      .toEqual({ status: "not-reproduced", differences: ["datasets.manifest"] });
    const legacyArtifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), {
      parserVersion: "0.1.0"
    });
    expect(await verifyAnalysisArtifact(legacyArtifact, context, { parserVersion: "0.1.0", runtime }))
      .toEqual({ status: "incompatible", differences: ["runtime.identity"] });
  });

  it("returns no matches for an empty inventory", () => {
    const database = createInventoryDatabase({ entries: [], sources: SOURCES });
    expect(database.maxSequenceCodePoints).toBe(0);
    expect(resolveInventoryMatches(parse("abc"), database)).toEqual([]);
  });
  it("embeds source snapshots and content reviews in matched artifact candidates", async () => {
    const { createSourceSnapshotEvidence, createContentReview } = await import("../packages/data/src/provenance.js");
    const bytes = new TextEncoder().encode("authoritative chart snapshot");
    const snapshot = await createSourceSnapshotEvidence({
      source: SOURCES[0]!,
      bytes,
      expectedSha256: await (async () => {
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      })()
    });
    const entry = INITIAL_INVENTORY.find(item => item.sequence === "p")!;
    const review = createContentReview({
      sourceId: "ipa-chart",
      recordId: entry.id,
      locator: "Consonants table / Pulmonic consonants",
      status: "supported",
      method: "manual comparison against the cited chart",
      reviewer: "test-reviewer",
      reviewedAt: "2026-12-19T00:00:00.000Z"
    });
    const inventory = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY],
      sources: SOURCES,
      sourceSnapshots: [snapshot],
      contentReviews: [review]
    });
    const context = createAnalysisContext({ inventory, sources: SOURCES });
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), {
      parserVersion: "0.1.0"
    });
    const candidate = artifact.result.matches[0]?.candidates[0];
    expect(candidate?.sourceSnapshots).toEqual([snapshot]);
    expect(candidate?.contentReviews).toEqual([review]);
    const restored = await deserializeAnalysisArtifact(await serializeAnalysisArtifact(artifact));
    expect(restored.result.matches[0]?.candidates[0]?.sourceSnapshots).toEqual([snapshot]);
    expect(restored.result.matches[0]?.candidates[0]?.contentReviews).toEqual([review]);
  });

  it("creates a fingerprint-bearing reproducibility manifest on demand", async () => {
    const database = createInventoryDatabase({
      entries: [...INITIAL_INVENTORY],
      sources: SOURCES,
      dataset: { id: "shakeflake.seed-inventory", version: "0.1.0", schemaVersion: "1" }
    });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    expect(context.manifest.contentFingerprints.inventory).toBeNull();
    const manifest = await context.createReproducibilityManifest();
    expect(manifest.contentFingerprints.inventory).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(manifest.contentFingerprints.phonetics).toBeNull();
    expect(manifest.contentFingerprints.diacritics).toBeNull();
    expect(manifest.contentFingerprints.unicode).toBeNull();
    expect(Object.isFrozen(manifest.contentFingerprints)).toBe(true);
  });

  it("signs and verifies the exact serialized artifact with a caller-owned key", async () => {
    const database = createInventoryDatabase({ entries: [...INITIAL_INVENTORY], sources: SOURCES });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), { parserVersion: "0.1.0" });
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]) as CryptoKeyPair;
    const { signAnalysisArtifact, verifySignedAnalysisArtifact } = await import("../packages/analyzer/src/signature.js");
    const signed = await signAnalysisArtifact(artifact, keys.privateKey, "test-key-1");
    expect((await verifySignedAnalysisArtifact(signed, keys.publicKey)).status).toBe("valid");
    const tampered = { ...signed, artifact: signed.artifact + " " };
    expect((await verifySignedAnalysisArtifact(tampered, keys.publicKey)).status).toBe("invalid");
    expect(signed.signature.keyId).toBe("test-key-1");
  });

  it("reports source integrity, content support, and evidence completeness separately", async () => {
    const { createSourceSnapshotEvidence, createContentReview } = await import("../packages/data/src/provenance.js");
    const bytes = new TextEncoder().encode("source bytes");
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const entry = INITIAL_INVENTORY.find(item => item.sequence === "p")!;
    const snapshot = await createSourceSnapshotEvidence({ source: SOURCES[0]!, bytes, expectedSha256: sha256 });
    const review = createContentReview({
      sourceId: "ipa-chart", recordId: entry.id, locator: "Consonants / Pulmonic",
      status: "supported", method: "manual source comparison", reviewer: "fixture",
      reviewedAt: "2026-12-19T00:00:00.000Z"
    });
    const inventory = createInventoryDatabase({ entries: [...INITIAL_INVENTORY], sources: SOURCES, sourceSnapshots: [snapshot], contentReviews: [review] });
    const context = createAnalysisContext({ inventory, sources: SOURCES });
    const runtime = { analyzerVersion: "0.1.0", coreVersion: "0.1.0", dataVersion: "0.1.0" };
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), { parserVersion: "0.1.0", runtime });
    const { createArtifactVerificationReport } = await import("../packages/analyzer/src/verification-report.js");
    const result = await createArtifactVerificationReport(artifact, context, {
      parserVersion: "0.1.0", runtime, verifierVersion: "0.1.0",
      signature: { cryptographicStatus: "valid", keyId: "trusted-key", keyTrust: "trusted" }
    });
    expect(result.sourceEvidence.sourceIntegrity.matched).toBe(1);
    expect(result.sourceEvidence.contentSupport.supported).toBe(1);
    expect(result.sourceEvidence.completeness).toBe("complete");
    expect(result.sourceEvidence.status).toBe("supported");
    expect(result.overallStatus).toBe("verified");
    expect(result.sourceEvidence.artifactIntegrity).toBe("not-checked");
  });

  it("creates an independent verification report with explicit key trust", async () => {
    const database = createInventoryDatabase({ entries: [...INITIAL_INVENTORY], sources: SOURCES });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const runtime = { analyzerVersion: "0.1.0", coreVersion: "0.1.0", dataVersion: "0.1.0" };
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), { parserVersion: "0.1.0", runtime });
    const { createArtifactVerificationReport } = await import("../packages/analyzer/src/verification-report.js");
    const report = await createArtifactVerificationReport(artifact, context, {
      parserVersion: "0.1.0", runtime, verifierVersion: "0.1.0",
      verifiedAt: "2026-12-19T00:00:00.000Z",
      signature: { cryptographicStatus: "valid", keyId: "fixture-key", keyTrust: "unknown" }
    });
    expect(report.overallStatus).toBe("partially-verified");
    expect(report.signature.keyTrust).toBe("unknown");
    expect(Object.isFrozen(report)).toBe(true);
    const trusted = await createArtifactVerificationReport(artifact, context, {
      parserVersion: "0.1.0", runtime, verifierVersion: "0.1.0",
      signature: { cryptographicStatus: "valid", keyId: "fixture-key", keyTrust: "trusted" }
    });
    // Without source snapshots and record-level reviews, trusted signing alone is partial verification.
    expect(trusted.overallStatus).toBe("partially-verified");
    const revoked = await createArtifactVerificationReport(artifact, context, {
      parserVersion: "0.1.0", runtime, verifierVersion: "0.1.0",
      signature: { cryptographicStatus: "valid", keyId: "fixture-key", keyTrust: "revoked" }
    });
    expect(revoked.overallStatus).toBe("failed");
  });

  it("round-trips verification reports and rejects modified or malformed envelopes", async () => {
    const { createArtifactVerificationReport } = await import("../packages/analyzer/src/verification-report.js");
    const database = createInventoryDatabase({ entries: [...INITIAL_INVENTORY], sources: SOURCES });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const runtime = { analyzerVersion: "0.1.0", coreVersion: "0.1.0", dataVersion: "0.1.0" };
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), { parserVersion: "0.1.0", runtime });
    const report = await createArtifactVerificationReport(artifact, context, {
      parserVersion: "0.1.0", runtime, verifierVersion: "0.1.0",
      verifiedAt: "2026-12-19T00:00:00.000Z"
    });
    const serialized = await serializeArtifactVerificationReport(report);
    const restored = await deserializeArtifactVerificationReport(serialized);
    expect(restored).toEqual(report);
    expect(Object.isFrozen(restored)).toBe(true);
    expect(Object.isFrozen(restored.sourceEvidence.sourceIntegrity)).toBe(true);
    expect(await serializeArtifactVerificationReport(restored)).toBe(serialized);
    await expect(deserializeArtifactVerificationReport("{")).rejects.toThrow(/valid JSON/);
    const envelope = JSON.parse(serialized) as Record<string, unknown>;
    await expect(deserializeArtifactVerificationReport(JSON.stringify({ ...envelope, formatVersion: 2 })))
      .rejects.toThrow(/Unsupported/);
    const changed = structuredClone(envelope) as { payload: { verifierVersion: string } };
    changed.payload.verifierVersion = "tampered";
    await expect(deserializeArtifactVerificationReport(JSON.stringify(changed)))
      .rejects.toThrow(/integrity check/);
  });

  it("signs verification reports independently and verifies before parsing payload", async () => {
    const database = createInventoryDatabase({ entries: [...INITIAL_INVENTORY], sources: SOURCES });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), {
      parserVersion: "0.1.0"
    });
    const { createArtifactVerificationReport } = await import("../packages/analyzer/src/verification-report.js");
    const report = await createArtifactVerificationReport(artifact, context, {
      parserVersion: "0.1.0", verifierVersion: "0.1.0",
      verifiedAt: "2026-12-19T00:00:00.000Z"
    });
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const signed = await signArtifactVerificationReport(report, keys.privateKey, "report-key-1");
    const verified = await verifySignedArtifactVerificationReport(signed, keys.publicKey);
    expect(verified.status).toBe("valid");
    if (verified.status === "valid") expect(verified.report).toEqual(report);
    expect(signed.signature.keyId).toBe("report-key-1");
    const changed = { ...signed, report: signed.report + " " };
    expect(await verifySignedArtifactVerificationReport(changed, keys.publicKey))
      .toMatchObject({ status: "invalid", keyId: "report-key-1" });
  });


  it("applies registry trust, validity windows, and revocation policy to signed reports", async () => {
    const { createVerificationKeyRegistry, evaluateVerificationKeyTrust, verifySignedArtifactVerificationReportWithRegistry } =
      await import("../packages/analyzer/src/key-registry.js");
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const record = {
      keyId: "registry-key", publicKey: keys.publicKey, purposes: ["verification-report-signing"] as const, trust: "trusted" as const,
      validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2027-01-01T00:00:00.000Z"
    };
    const registry = createVerificationKeyRegistry([record]);
    expect(registry.size).toBe(1);
    expect(Object.isFrozen(registry.list())).toBe(true);
    expect(evaluateVerificationKeyTrust(registry.get("registry-key")!, {
      evaluatedAt: "2026-12-19T00:00:00.000Z"
    }).status).toBe("trusted");
    expect(evaluateVerificationKeyTrust(registry.get("registry-key")!, {
      evaluatedAt: "2027-01-01T00:00:00.000Z"
    }).status).toBe("expired");
    expect(() => createVerificationKeyRegistry([record, record])).toThrow(/Duplicate/);

    const database = createInventoryDatabase({ entries: [...INITIAL_INVENTORY], sources: SOURCES });
    const context = createAnalysisContext({ inventory: database, sources: SOURCES });
    const artifact = await createAnalysisArtifact(context, parse("p", { notation: "ipa" }), {
      parserVersion: "0.1.0"
    });
    const { createArtifactVerificationReport } = await import("../packages/analyzer/src/verification-report.js");
    const report = await createArtifactVerificationReport(artifact, context, {
      parserVersion: "0.1.0", verifierVersion: "0.1.0",
      verifiedAt: "2026-12-19T00:00:00.000Z"
    });
    const signed = await signArtifactVerificationReport(report, keys.privateKey, "registry-key");
    expect((await verifySignedArtifactVerificationReportWithRegistry(signed, registry, {
      evaluatedAt: "2026-12-19T00:00:00.000Z"
    })).status).toBe("valid");
    expect((await verifySignedArtifactVerificationReportWithRegistry(signed, registry, {
      evaluatedAt: "2027-01-01T00:00:00.000Z"
    })).status).toBe("outside-validity");
    expect((await verifySignedArtifactVerificationReportWithRegistry(signed, createVerificationKeyRegistry([]))).status)
      .toBe("unknown-key");

    const revoked = createVerificationKeyRegistry([{
      keyId: "registry-key", publicKey: keys.publicKey, purposes: ["verification-report-signing"], trust: "revoked",
      revokedAt: "2026-12-20T00:00:00.000Z", trustBeforeRevocation: "trusted"
    }]);
    expect((await verifySignedArtifactVerificationReportWithRegistry(signed, revoked, {
      evaluatedAt: "2026-12-19T00:00:00.000Z", revocationMode: "effective-time"
    })).status).toBe("valid");
    expect((await verifySignedArtifactVerificationReportWithRegistry(signed, revoked, {
      evaluatedAt: "2026-12-19T00:00:00.000Z", revocationMode: "current-state"
    })).status).toBe("revoked-key");
  });


  it("persists public-key registries and rotates keys without retaining private material", async () => {
    const {
      createVerificationKeyRegistry, serializeVerificationKeyRegistry,
      deserializeVerificationKeyRegistry, rotateVerificationKey, verifyVerificationKeyRegistryHistory
    } = await import("../packages/analyzer/src/key-registry.js");
    const first = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const second = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const registry = createVerificationKeyRegistry([{
      keyId: "old-key", publicKey: first.publicKey, purposes: ["verification-report-signing"], trust: "trusted",
      validFrom: "2026-01-01T00:00:00.000Z"
    }]);
    const serialized = await serializeVerificationKeyRegistry(registry);
    const restored = await deserializeVerificationKeyRegistry(serialized);
    expect(restored.get("old-key")?.trust).toBe("trusted");
    expect(restored.get("old-key")?.purposes).toEqual(["verification-report-signing"]);
    expect(restored.get("old-key")?.publicKey.usages).toEqual(["verify"]);
    expect(await serializeVerificationKeyRegistry(restored)).toBe(serialized);
    const tampered = JSON.parse(serialized) as Record<string, unknown>;
    tampered.integrity = "sha256:" + "0".repeat(64);
    await expect(deserializeVerificationKeyRegistry(JSON.stringify(tampered))).rejects.toThrow(/integrity/);

    const rotated = rotateVerificationKey(registry, "old-key", {
      keyId: "new-key", publicKey: second.publicKey, purposes: ["verification-report-signing"], trust: "trusted",
      validFrom: "2026-12-19T00:00:00.000Z"
    }, { rotatedAt: "2026-12-19T12:00:00.000Z", reason: "Scheduled rotation" });
    expect(rotated.get("old-key")?.trust).toBe("revoked");
    expect(rotated.get("old-key")?.revocationReason).toBe("Scheduled rotation");
    expect(rotated.get("new-key")?.trust).toBe("trusted");
    expect(rotated.history()).toHaveLength(1);
    expect(verifyVerificationKeyRegistryHistory(rotated)).toMatchObject({ status: "valid", eventCount: 1, issues: [] });
    expect(rotated.history()[0]).toMatchObject({
      type: "key-rotated", keyId: "old-key", replacementKeyId: "new-key",
      occurredAt: "2026-12-19T12:00:00.000Z"
    });
    const restoredRotation = await deserializeVerificationKeyRegistry(await serializeVerificationKeyRegistry(rotated));
    expect(restoredRotation.history()).toEqual(rotated.history());
    expect(verifyVerificationKeyRegistryHistory(restoredRotation).status).toBe("valid");
    expect(registry.get("old-key")?.trust).toBe("trusted");
    expect(() => rotateVerificationKey(registry, "missing", {
      keyId: "next", publicKey: second.publicKey, purposes: ["verification-report-signing"], trust: "trusted"
    }, { rotatedAt: "2026-12-19T12:00:00.000Z" })).toThrow(/unknown key/);
  });


  it("rejects registry keys whose declared purpose does not authorize report signing", async () => {
    const { createVerificationKeyRegistry, verifySignedArtifactVerificationReportWithRegistry } =
      await import("../packages/analyzer/src/key-registry.js");
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const registry = createVerificationKeyRegistry([{
      keyId: "analysis-only", publicKey: keys.publicKey,
      purposes: ["analysis-artifact-signing"], trust: "trusted"
    }]);
    const signed = {
      format: "shakeflake-signed-verification-report" as const,
      formatVersion: 1 as const,
      report: "{}",
      signature: { algorithm: "ECDSA-P256-SHA256" as const, keyId: "analysis-only", value: "AA" }
    };
    expect(await verifySignedArtifactVerificationReportWithRegistry(signed, registry))
      .toMatchObject({ status: "wrong-purpose", keyId: "analysis-only" });
  });



  it("detects lifecycle history that conflicts with the current key snapshot", async () => {
    const { createVerificationKeyRegistry, verifyVerificationKeyRegistryHistory } =
      await import("../packages/analyzer/src/key-registry.js");
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const registry = createVerificationKeyRegistry([{
      keyId: "still-active", publicKey: keys.publicKey,
      purposes: ["verification-report-signing"], trust: "trusted"
    }], [{
      type: "key-revoked", keyId: "still-active", replacementKeyId: null,
      occurredAt: "2026-12-19T12:00:00.000Z", reason: "Test inconsistency"
    }]);
    expect(verifyVerificationKeyRegistryHistory(registry)).toMatchObject({
      status: "invalid", eventCount: 1
    });
  });


  it("revokes a key immutably, records lifecycle history, and persists the revocation", async () => {
    const {
      createVerificationKeyRegistry, revokeVerificationKey,
      serializeVerificationKeyRegistry, deserializeVerificationKeyRegistry,
      verifyVerificationKeyRegistryHistory, rotateVerificationKey
    } = await import("../packages/analyzer/src/key-registry.js");
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const original = createVerificationKeyRegistry([{
      keyId: "revoke-me", publicKey: keys.publicKey,
      purposes: ["verification-report-signing", "analysis-artifact-signing"],
      trust: "trusted", validFrom: "2026-01-01T00:00:00.000Z"
    }]);
    const revoked = revokeVerificationKey(original, "revoke-me", {
      revokedAt: "2026-12-19T12:00:00.000Z", reason: "Compromised key"
    });
    expect(original.get("revoke-me")?.trust).toBe("trusted");
    expect(revoked.get("revoke-me")).toMatchObject({
      trust: "revoked", revokedAt: "2026-12-19T12:00:00.000Z",
      trustBeforeRevocation: "trusted", revocationReason: "Compromised key",
      purposes: ["verification-report-signing", "analysis-artifact-signing"]
    });
    expect(revoked.get("revoke-me")?.publicKey).toBe(keys.publicKey);
    expect(revoked.history()).toEqual([{
      type: "key-revoked", keyId: "revoke-me", replacementKeyId: null,
      occurredAt: "2026-12-19T12:00:00.000Z", reason: "Compromised key"
    }]);
    expect(verifyVerificationKeyRegistryHistory(revoked)).toMatchObject({
      status: "valid", eventCount: 1, issues: []
    });
    expect(() => revokeVerificationKey(revoked, "revoke-me", {
      revokedAt: "2026-12-19T13:00:00.000Z"
    })).toThrow(/already revoked/);
    expect(() => revokeVerificationKey(original, "missing", {
      revokedAt: "2026-12-19T13:00:00.000Z"
    })).toThrow(/unknown key/);
    expect(() => rotateVerificationKey(revoked, "revoke-me", {
      keyId: "replacement", publicKey: keys.publicKey,
      purposes: ["verification-report-signing", "analysis-artifact-signing"], trust: "trusted"
    }, { rotatedAt: "2026-12-19T13:00:00.000Z" })).toThrow(/already revoked/);
    const restored = await deserializeVerificationKeyRegistry(await serializeVerificationKeyRegistry(revoked));
    expect(restored.history()).toEqual(revoked.history());
    expect(restored.get("revoke-me")?.trust).toBe("revoked");
    expect(verifyVerificationKeyRegistryHistory(restored).status).toBe("valid");
  });


  it("creates independently verifiable registry checkpoints and enforces chain continuity", async () => {
    const {
      createVerificationKeyRegistry, createVerificationKeyRegistryCheckpoint,
      verifyVerificationKeyRegistryCheckpoint, revokeVerificationKey
    } = await import("../packages/analyzer/src/key-registry.js");
    const signingKeys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const registryKeys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const registry = createVerificationKeyRegistry([{
      keyId: "checkpoint-subject", publicKey: registryKeys.publicKey,
      purposes: ["verification-report-signing"], trust: "trusted"
    }]);
    const first = await createVerificationKeyRegistryCheckpoint(
      registry, signingKeys.privateKey, "audit-authority",
      { createdAt: "2026-12-19T10:00:00.000Z" }
    );
    const firstVerified = await verifyVerificationKeyRegistryCheckpoint(
      first, registry, signingKeys.publicKey, { expectedPreviousCheckpointDigest: null }
    );
    expect(firstVerified.status).toBe("valid");
    if (firstVerified.status !== "valid") throw new Error("Expected valid genesis checkpoint.");
    const changedRegistry = revokeVerificationKey(registry, "checkpoint-subject", {
      revokedAt: "2026-12-19T11:00:00.000Z", reason: "Routine test revocation"
    });
    const second = await createVerificationKeyRegistryCheckpoint(
      changedRegistry, signingKeys.privateKey, "audit-authority",
      { createdAt: "2026-12-19T12:00:00.000Z", previousCheckpointDigest: firstVerified.checkpointDigest }
    );
    expect((await verifyVerificationKeyRegistryCheckpoint(
      second, changedRegistry, signingKeys.publicKey,
      { expectedPreviousCheckpointDigest: firstVerified.checkpointDigest }
    )).status).toBe("valid");
    expect((await verifyVerificationKeyRegistryCheckpoint(
      second, changedRegistry, signingKeys.publicKey,
      { expectedPreviousCheckpointDigest: null }
    )).status).toBe("chain-mismatch");
    expect((await verifyVerificationKeyRegistryCheckpoint(
      first, changedRegistry, signingKeys.publicKey
    )).status).toBe("registry-mismatch");
    const tampered = { ...first, signerKeyId: "attacker" };
    expect((await verifyVerificationKeyRegistryCheckpoint(
      tampered, registry, signingKeys.publicKey
    )).status).toBe("invalid-signature");
  });


  it("round-trips signed registry checkpoints as strict durable records", async () => {
    const {
      createVerificationKeyRegistry, createVerificationKeyRegistryCheckpoint,
      serializeVerificationKeyRegistryCheckpoint, deserializeVerificationKeyRegistryCheckpoint,
      verifyVerificationKeyRegistryCheckpoint
    } = await import("../packages/analyzer/src/key-registry.js");
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const subject = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const registry = createVerificationKeyRegistry([{
      keyId: "subject", publicKey: subject.publicKey,
      purposes: ["verification-report-signing"], trust: "trusted"
    }]);
    const checkpoint = await createVerificationKeyRegistryCheckpoint(
      registry, keys.privateKey, "audit-key", { createdAt: "2026-12-19T10:00:00.000Z" }
    );
    const serialized = serializeVerificationKeyRegistryCheckpoint(checkpoint);
    const restored = deserializeVerificationKeyRegistryCheckpoint(serialized);
    expect(restored).toEqual(checkpoint);
    expect(Object.isFrozen(restored)).toBe(true);
    expect(serializeVerificationKeyRegistryCheckpoint(restored)).toBe(serialized);
    expect((await verifyVerificationKeyRegistryCheckpoint(restored, registry, keys.publicKey)).status).toBe("valid");
    expect(() => deserializeVerificationKeyRegistryCheckpoint("{")).toThrow(/valid JSON/);
    expect(() => deserializeVerificationKeyRegistryCheckpoint(JSON.stringify({ ...checkpoint, extra: true })))
      .toThrow(/Malformed/);
    expect(() => deserializeVerificationKeyRegistryCheckpoint(JSON.stringify({ ...checkpoint, historyCount: -1 })))
      .toThrow(/Malformed/);
  });


  it("verifies checkpoint chains, chronology, expected heads, and current registry state", async () => {
    const {
      createVerificationKeyRegistry, createVerificationKeyRegistryCheckpoint,
      verifyVerificationKeyRegistryCheckpoint, verifyVerificationKeyRegistryCheckpointChain,
      revokeVerificationKey
    } = await import("../packages/analyzer/src/key-registry.js");
    const authority = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const subject = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]
    ) as CryptoKeyPair;
    const initial = createVerificationKeyRegistry([{
      keyId: "chain-subject", publicKey: subject.publicKey,
      purposes: ["verification-report-signing"], trust: "trusted"
    }]);
    const first = await createVerificationKeyRegistryCheckpoint(
      initial, authority.privateKey, "chain-authority", { createdAt: "2026-12-20T09:00:00.000Z" }
    );
    const firstResult = await verifyVerificationKeyRegistryCheckpoint(first, initial, authority.publicKey);
    if (firstResult.status !== "valid") throw new Error("Expected first checkpoint to verify.");
    const updated = revokeVerificationKey(initial, "chain-subject", {
      revokedAt: "2026-12-20T10:00:00.000Z"
    });
    const second = await createVerificationKeyRegistryCheckpoint(
      updated, authority.privateKey, "chain-authority",
      { createdAt: "2026-12-20T11:00:00.000Z", previousCheckpointDigest: firstResult.checkpointDigest }
    );
    const secondResult = await verifyVerificationKeyRegistryCheckpoint(second, updated, authority.publicKey);
    if (secondResult.status !== "valid") throw new Error("Expected second checkpoint to verify.");
    const verified = await verifyVerificationKeyRegistryCheckpointChain(
      [first, second], updated, authority.publicKey,
      { expectedHeadCheckpointDigest: secondResult.checkpointDigest, expectedSignerKeyId: "chain-authority" }
    );
    expect(verified).toMatchObject({ status: "valid", checkpointCount: 2, verifiedCheckpointCount: 2 });
    expect((await verifyVerificationKeyRegistryCheckpointChain(
      [second], updated, authority.publicKey
    )).status).toBe("chain-mismatch");
    expect((await verifyVerificationKeyRegistryCheckpointChain(
      [first, second], initial, authority.publicKey
    )).status).toBe("registry-mismatch");
    expect((await verifyVerificationKeyRegistryCheckpointChain(
      [first, second], updated, authority.publicKey, { expectedSignerKeyId: "different-authority" }
    )).status).toBe("invalid-signature");
    expect((await verifyVerificationKeyRegistryCheckpointChain(
      [], updated, authority.publicKey
    )).status).toBe("empty");
    const altered = { ...second, createdAt: "2026-12-20T08:00:00.000Z" };
    expect((await verifyVerificationKeyRegistryCheckpointChain(
      [first, altered], updated, authority.publicKey
    )).status).toBe("invalid-signature");
  });


  it("verifies checkpoint chains through a separate authority registry and enforces signer purpose and trust", async () => {
    const {
      createVerificationKeyRegistry, createVerificationKeyRegistryCheckpoint,
      verifyVerificationKeyRegistryCheckpointChainWithRegistry, rotateVerificationKey
    } = await import("../packages/analyzer/src/key-registry.js");
    const authorityA = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const authorityB = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const subjectKey = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const subject = createVerificationKeyRegistry([{
      keyId: "authority-chain-subject", publicKey: subjectKey.publicKey,
      purposes: ["verification-report-signing"], trust: "trusted"
    }]);
    const genesis = await createVerificationKeyRegistryCheckpoint(
      subject, authorityA.privateKey, "authority-a", { createdAt: "2026-12-20T08:00:00.000Z" }
    );
    const { verifyVerificationKeyRegistryCheckpoint } = await import("../packages/analyzer/src/key-registry.js");
    const firstVerified = await verifyVerificationKeyRegistryCheckpoint(genesis, subject, authorityA.publicKey);
    if (firstVerified.status !== "valid") throw new Error("Expected valid genesis checkpoint.");
    const nextSubject = createVerificationKeyRegistry([{
      keyId: "authority-chain-subject", publicKey: subjectKey.publicKey,
      purposes: ["verification-report-signing"], trust: "trusted"
    }]);
    const second = await createVerificationKeyRegistryCheckpoint(
      nextSubject, authorityB.privateKey, "authority-b",
      { createdAt: "2026-12-20T09:00:00.000Z", previousCheckpointDigest: firstVerified.checkpointDigest }
    );
    const authorities = createVerificationKeyRegistry([
      { keyId: "authority-a", publicKey: authorityA.publicKey, purposes: ["registry-checkpoint-signing"], trust: "trusted" },
      { keyId: "authority-b", publicKey: authorityB.publicKey, purposes: ["registry-checkpoint-signing"], trust: "trusted" }
    ]);
    const valid = await verifyVerificationKeyRegistryCheckpointChainWithRegistry(
      [genesis, second], nextSubject, authorities,
      { evaluatedAt: "2026-12-20T10:00:00.000Z" }
    );
    expect(valid).toMatchObject({ status: "valid", checkpointCount: 2, verifiedCheckpointCount: 2 });
    expect((await verifyVerificationKeyRegistryCheckpointChainWithRegistry(
      [genesis, second], nextSubject,
      createVerificationKeyRegistry([{ keyId: "other", publicKey: authorityA.publicKey, purposes: ["registry-checkpoint-signing"], trust: "trusted" }])
    )).status).toBe("unknown-key");
    expect((await verifyVerificationKeyRegistryCheckpointChainWithRegistry(
      [genesis], subject,
      createVerificationKeyRegistry([{ keyId: "authority-a", publicKey: authorityA.publicKey, purposes: ["verification-report-signing"], trust: "trusted" }])
    )).status).toBe("wrong-purpose");
    expect((await verifyVerificationKeyRegistryCheckpointChainWithRegistry(
      [genesis], subject,
      createVerificationKeyRegistry([{ keyId: "authority-a", publicKey: authorityA.publicKey, purposes: ["registry-checkpoint-signing"], trust: "untrusted" }])
    )).status).toBe("untrusted-key");
    expect((await verifyVerificationKeyRegistryCheckpointChainWithRegistry(
      [genesis], subject,
      createVerificationKeyRegistry([{ keyId: "authority-a", publicKey: authorityA.publicKey, purposes: ["registry-checkpoint-signing"], trust: "unknown" }])
    )).status).toBe("trust-unknown");
    expect((await verifyVerificationKeyRegistryCheckpointChainWithRegistry(
      [genesis], subject,
      createVerificationKeyRegistry([{ keyId: "authority-a", publicKey: authorityA.publicKey, purposes: ["registry-checkpoint-signing"], trust: "revoked", revokedAt: "2026-12-20T07:00:00.000Z" }])
    )).status).toBe("revoked-key");
    expect((await verifyVerificationKeyRegistryCheckpointChainWithRegistry(
      [genesis], subject,
      createVerificationKeyRegistry([{ keyId: "authority-a", publicKey: authorityA.publicKey, purposes: ["registry-checkpoint-signing"], trust: "trusted", validUntil: "2026-12-20T07:00:00.000Z" }]),
      { evaluatedAt: "2026-12-20T10:00:00.000Z" }
    )).status).toBe("outside-validity");
    const nextAuthorityKeys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const rotatedAuthorities = rotateVerificationKey(
      authorities, "authority-a",
      { keyId: "authority-a2", publicKey: nextAuthorityKeys.publicKey,
        purposes: ["registry-checkpoint-signing"], trust: "trusted" },
      { rotatedAt: "2026-12-20T08:30:00.000Z", reason: "Scheduled authority rotation" }
    );
    const secondResult = await verifyVerificationKeyRegistryCheckpoint(second, nextSubject, authorityB.publicKey);
    if (secondResult.status !== "valid") throw new Error("Expected second authority checkpoint.");
    const third = await createVerificationKeyRegistryCheckpoint(
      nextSubject, nextAuthorityKeys.privateKey, "authority-a2",
      { createdAt: "2026-12-20T10:00:00.000Z", previousCheckpointDigest: secondResult.checkpointDigest }
    );
    expect((await verifyVerificationKeyRegistryCheckpointChainWithRegistry(
      [genesis, second, third], nextSubject, rotatedAuthorities,
      { evaluatedAt: "2026-12-20T11:00:00.000Z" }
    )).status).toBe("revoked-key");
    const historical = await verifyVerificationKeyRegistryCheckpointChainWithRegistry(
      [genesis, second, third], nextSubject, rotatedAuthorities,
      { revocationMode: "effective-time", requireTrusted: true },
      { evaluateSignerAtCheckpointTime: true }
    );
    expect(historical).toMatchObject({ status: "valid", verifiedCheckpointCount: 3 });
  });


  it("checks each checkpoint against its historical registry snapshot and rejects history regression", async () => {
    const {
      createVerificationKeyRegistry, createVerificationKeyRegistryCheckpoint,
      verifyVerificationKeyRegistryCheckpoint, verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots,
      revokeVerificationKey
    } = await import("../packages/analyzer/src/key-registry.js");
    const authority = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const subjectKey = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const initial = createVerificationKeyRegistry([{
      keyId: "snapshot-subject", publicKey: subjectKey.publicKey,
      purposes: ["verification-report-signing"], trust: "trusted"
    }]);
    const first = await createVerificationKeyRegistryCheckpoint(
      initial, authority.privateKey, "snapshot-authority",
      { createdAt: "2026-12-20T07:00:00.000Z" }
    );
    const firstVerified = await verifyVerificationKeyRegistryCheckpoint(first, initial, authority.publicKey);
    if (firstVerified.status !== "valid") throw new Error("Expected first snapshot checkpoint.");
    const updated = revokeVerificationKey(initial, "snapshot-subject", {
      revokedAt: "2026-12-20T08:00:00.000Z", reason: "Snapshot history test"
    });
    const second = await createVerificationKeyRegistryCheckpoint(
      updated, authority.privateKey, "snapshot-authority",
      { createdAt: "2026-12-20T09:00:00.000Z", previousCheckpointDigest: firstVerified.checkpointDigest }
    );
    const secondVerified = await verifyVerificationKeyRegistryCheckpoint(second, updated, authority.publicKey);
    if (secondVerified.status !== "valid") throw new Error("Expected second snapshot checkpoint.");
    expect(await verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots(
      [first, second], [initial, updated], authority.publicKey,
      { expectedHeadCheckpointDigest: secondVerified.checkpointDigest }
    )).toMatchObject({ status: "valid", verifiedCheckpointCount: 2 });
    expect((await verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots(
      [first, second], [updated], authority.publicKey
    )).status).toBe("snapshot-count-mismatch");
    expect((await verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots(
      [first, second], [updated, initial], authority.publicKey
    )).status).toBe("registry-mismatch");
    const rewrittenHistory = createVerificationKeyRegistry([{
      keyId: "snapshot-subject", publicKey: subjectKey.publicKey,
      purposes: ["verification-report-signing"], trust: "revoked",
      revokedAt: "2026-12-20T08:00:00.000Z"
    }]);
    const rewritten = await createVerificationKeyRegistryCheckpoint(
      rewrittenHistory, authority.privateKey, "snapshot-authority",
      { createdAt: "2026-12-20T10:00:00.000Z", previousCheckpointDigest: secondVerified.checkpointDigest }
    );
    expect((await verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots(
      [first, second, rewritten], [initial, updated, rewrittenHistory], authority.publicKey
    )).status).toBe("history-regression");
  });


  it("persists, appends, restores, and verifies a registry audit log", async () => {
    const {
      createVerificationKeyRegistry, createVerificationKeyRegistryCheckpoint,
      createVerificationKeyRegistryAuditLog, appendVerificationKeyRegistryAuditLog,
      serializeVerificationKeyRegistryAuditLog, deserializeVerificationKeyRegistryAuditLog,
      verifyVerificationKeyRegistryAuditLog, revokeVerificationKey
    } = await import("../packages/analyzer/src/key-registry.js");
    const authority = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const subject = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const firstRegistry = createVerificationKeyRegistry([{
      keyId: "audit-subject", publicKey: subject.publicKey,
      purposes: ["verification-report-signing"], trust: "trusted"
    }]);
    const firstCheckpoint = await createVerificationKeyRegistryCheckpoint(
      firstRegistry, authority.privateKey, "audit-authority",
      { createdAt: "2026-12-20T06:00:00.000Z" }
    );
    let log = await createVerificationKeyRegistryAuditLog(firstCheckpoint, firstRegistry, authority.publicKey);
    const secondRegistry = revokeVerificationKey(firstRegistry, "audit-subject", {
      revokedAt: "2026-12-20T07:00:00.000Z", reason: "Audit-log append test"
    });
    const firstCheck = await verifyVerificationKeyRegistryAuditLog(log, authority.publicKey);
    if (firstCheck.status !== "valid" || !firstCheck.headCheckpointDigest) {
      throw new Error("Expected valid audit log genesis.");
    }
    const secondCheckpoint = await createVerificationKeyRegistryCheckpoint(
      secondRegistry, authority.privateKey, "audit-authority",
      { createdAt: "2026-12-20T08:00:00.000Z", previousCheckpointDigest: firstCheck.headCheckpointDigest }
    );
    log = await appendVerificationKeyRegistryAuditLog(log, secondCheckpoint, secondRegistry, authority.publicKey);
    const serialized = await serializeVerificationKeyRegistryAuditLog(log);
    const restored = await deserializeVerificationKeyRegistryAuditLog(serialized);
    expect(await verifyVerificationKeyRegistryAuditLog(restored, authority.publicKey)).toMatchObject({
      status: "valid", entryCount: 2, verifiedEntryCount: 2
    });
    expect(() => JSON.parse(serialized)).not.toThrow();
    const altered = serialized.replace("Audit-log append test", "Altered append test");
    await expect(deserializeVerificationKeyRegistryAuditLog(altered)).rejects.toThrow(/integrity/i);
  });


  it("verifies and appends audit checkpoints across authority key rotation", async () => {
    const {
      createVerificationKeyRegistry, createVerificationKeyRegistryCheckpoint,
      createVerificationKeyRegistryAuditLogWithRegistry,
      appendVerificationKeyRegistryAuditLogWithRegistry,
      appendVerificationKeyRegistryAuditLogWithRegistryCAS,
      RegistryAuditHeadConflictError,
      verifyVerificationKeyRegistryAuditLogWithRegistry,
      createRegistryAuditHeadReceipt, verifyRegistryAuditHeadReceiptChain,
      verifyRegistryAuditHeadReceiptsAgainstLog, serializeRegistryAuditHeadReceipt,
      deserializeRegistryAuditHeadReceipt,
      serializeVerificationKeyRegistryAuditLog, deserializeVerificationKeyRegistryAuditLog,
      rotateVerificationKey, revokeVerificationKey
    } = await import("../packages/analyzer/src/key-registry.js");
    const authorityA = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const authorityB = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const authorityA2 = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const authority = createVerificationKeyRegistry([
      { keyId: "audit-A", publicKey: authorityA.publicKey, purposes: ["registry-checkpoint-signing"], trust: "trusted" },
      { keyId: "audit-B", publicKey: authorityB.publicKey, purposes: ["registry-checkpoint-signing"], trust: "trusted" }
    ]);
    const subjectKey = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const subject0 = createVerificationKeyRegistry([{
      keyId: "audit-subject-rotation", publicKey: subjectKey.publicKey,
      purposes: ["verification-report-signing"], trust: "trusted"
    }]);
    const cp0 = await createVerificationKeyRegistryCheckpoint(
      subject0, authorityA.privateKey, "audit-A", { createdAt: "2026-12-20T06:00:00.000Z" }
    );
    let log = await createVerificationKeyRegistryAuditLogWithRegistry(cp0, subject0, authority);
    const subject1 = revokeVerificationKey(subject0, "audit-subject-rotation", {
      revokedAt: "2026-12-20T07:00:00.000Z", reason: "subject key retired"
    });
    const check0 = await verifyVerificationKeyRegistryAuditLogWithRegistry(log, authority);
    if (check0.status !== "valid" || !check0.headCheckpointDigest) throw new Error("Expected valid first checkpoint.");
    const cp1 = await createVerificationKeyRegistryCheckpoint(
      subject1, authorityB.privateKey, "audit-B",
      { createdAt: "2026-12-20T08:00:00.000Z", previousCheckpointDigest: check0.headCheckpointDigest }
    );
    log = await appendVerificationKeyRegistryAuditLogWithRegistryCAS(
      log, check0.headCheckpointDigest, 1, cp1, subject1, authority
    );
    const competingCheckpoint = await createVerificationKeyRegistryCheckpoint(
      subject1, authorityB.privateKey, "audit-B",
      { createdAt: "2026-12-20T08:00:30.000Z", previousCheckpointDigest: check0.headCheckpointDigest }
    );
    await expect(appendVerificationKeyRegistryAuditLogWithRegistryCAS(
      log, check0.headCheckpointDigest, 1, competingCheckpoint, subject1, authority
    )).rejects.toBeInstanceOf(RegistryAuditHeadConflictError);
    const rotatedAuthority = rotateVerificationKey(authority, "audit-A", {
      keyId: "audit-A2", publicKey: authorityA2.publicKey,
      purposes: ["registry-checkpoint-signing"], trust: "trusted"
    }, { rotatedAt: "2026-12-20T08:30:00.000Z", reason: "authority rotation" });
    const check1 = await verifyVerificationKeyRegistryAuditLogWithRegistry(log, rotatedAuthority);
    expect(check1.status).toBe("revoked-key");
    const checkHistorical = await verifyVerificationKeyRegistryAuditLogWithRegistry(
      log, rotatedAuthority, { revocationMode: "effective-time" },
      { evaluateSignerAtCheckpointTime: true }
    );
    expect(checkHistorical).toMatchObject({ status: "valid", verifiedEntryCount: 2 });
    const cp2 = await createVerificationKeyRegistryCheckpoint(
      subject1, authorityA2.privateKey, "audit-A2",
      { createdAt: "2026-12-20T10:00:00.000Z", previousCheckpointDigest: checkHistorical.headCheckpointDigest! }
    );
    log = await appendVerificationKeyRegistryAuditLogWithRegistry(
      log, cp2, subject1, rotatedAuthority, { revocationMode: "effective-time" },
      { evaluateSignerAtCheckpointTime: true }
    );
    const restored = await deserializeVerificationKeyRegistryAuditLog(
      await serializeVerificationKeyRegistryAuditLog(log)
    );
    expect(await verifyVerificationKeyRegistryAuditLogWithRegistry(
      restored, rotatedAuthority, { revocationMode: "effective-time" },
      { evaluateSignerAtCheckpointTime: true }
    )).toMatchObject({ status: "valid", entryCount: 3, verifiedEntryCount: 3 });

    const genesisLog = await createVerificationKeyRegistryAuditLogWithRegistry(cp0, subject0, authority);
    const genesisCheck = await verifyVerificationKeyRegistryAuditLogWithRegistry(genesisLog, authority);
    if (genesisCheck.status !== "valid" || !genesisCheck.headCheckpointDigest) {
      throw new Error("Expected a verified audit genesis before receipt creation.");
    }
    const twoEntryLog = await appendVerificationKeyRegistryAuditLogWithRegistryCAS(
      genesisLog, genesisCheck.headCheckpointDigest, 1, cp1, subject1, authority
    );
    const receipt0 = await createRegistryAuditHeadReceipt(
      twoEntryLog, authority, "audit-B", authorityB.privateKey,
      { logId: "shakeflake-test-log", createdAt: "2026-12-20T08:30:00.000Z" }
    );
    const receipt1 = await createRegistryAuditHeadReceipt(
      restored, rotatedAuthority, "audit-A2", authorityA2.privateKey,
      {
        logId: "shakeflake-test-log", createdAt: "2026-12-20T10:30:00.000Z",
        previousReceiptDigest: (await verifyRegistryAuditHeadReceiptChain(
          [receipt0], authority
        )).headReceiptDigest,
        policy: { revocationMode: "effective-time" },
        evaluateSignerAtCheckpointTime: true
      }
    );
    const receiptChain = [receipt0, receipt1];
    const receiptDigest = (await verifyRegistryAuditHeadReceiptChain(
      receiptChain, rotatedAuthority,
      { revocationMode: "effective-time" }
    )).headReceiptDigest!;
    expect(await verifyRegistryAuditHeadReceiptsAgainstLog(
      receiptChain, restored, rotatedAuthority,
      { revocationMode: "effective-time" },
      {
        expectedHeadReceiptDigest: receiptDigest, expectedLogId: "shakeflake-test-log",
        evaluateSignerAtCheckpointTime: true
      }
    )).toMatchObject({ status: "valid", receiptCount: 2, verifiedReceiptCount: 2 });
    const encodedReceipt = serializeRegistryAuditHeadReceipt(receipt1);
    expect(deserializeRegistryAuditHeadReceipt(encodedReceipt)).toEqual(receipt1);
    expect((await verifyRegistryAuditHeadReceiptChain(
      receiptChain, rotatedAuthority, { revocationMode: "effective-time" },
      { expectedHeadReceiptDigest: "sha256:" + "0".repeat(64) }
    )).status).toBe("head-mismatch");
    const alteredReceipt = { ...receipt1, entryCount: 2 };
    expect((await verifyRegistryAuditHeadReceiptChain(
      [receipt0, alteredReceipt], rotatedAuthority, { revocationMode: "effective-time" }
    )).status).toBe("chain-mismatch");
  });

});
