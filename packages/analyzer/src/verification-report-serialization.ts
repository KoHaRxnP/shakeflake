import { canonicalizeDatasetContent, fingerprintDatasetContent } from "@shakeflake/data";
import type { ArtifactVerificationReport } from "./verification-report.js";

export interface VerificationReportEnvelope {
  readonly format: "shakeflake-verification-report";
  readonly formatVersion: 1;
  readonly payload: ArtifactVerificationReport;
  readonly integrity: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
function assertCountGroup(value: unknown, keys: readonly string[], label: string): asserts value is Record<string, number> {
  if (!isRecord(value) || Object.keys(value).length !== keys.length ||
      keys.some(key => !isCount(value[key]))) throw new TypeError(`Invalid verification report ${label} counts.`);
}
function validateReport(value: unknown): asserts value is ArtifactVerificationReport {
  if (!isRecord(value) || value.schemaVersion !== 1 ||
      value.artifactFormat !== "shakeflake-analysis-artifact" ||
      typeof value.verifiedAt !== "string" || !Number.isFinite(Date.parse(value.verifiedAt)) ||
      !/^\d{4}-\d{2}-\d{2}T/.test(value.verifiedAt) ||
      typeof value.verifierVersion !== "string" || !value.verifierVersion.trim() ||
      !isRecord(value.analysis) ||
      !["reproduced", "not-reproduced", "incompatible"].includes(String(value.analysis.status)) ||
      !Array.isArray(value.analysis.differences) ||
      !value.analysis.differences.every(item => typeof item === "string") ||
      !isRecord(value.signature) ||
      !["valid", "invalid", "not-checked"].includes(String(value.signature.cryptographicStatus)) ||
      !(value.signature.keyId === null || (typeof value.signature.keyId === "string" && !!value.signature.keyId.trim())) ||
      !["trusted", "unknown", "untrusted", "revoked"].includes(String(value.signature.keyTrust)) ||
      !isRecord(value.sourceEvidence) || value.sourceEvidence.artifactIntegrity !== "not-checked" ||
      !["complete", "partial", "incomplete"].includes(String(value.sourceEvidence.completeness)) ||
      !["supported", "conflicted", "unknown"].includes(String(value.sourceEvidence.status)) ||
      !["verified", "partially-verified", "failed", "incompatible"].includes(String(value.overallStatus)) ||
      !Array.isArray(value.limitations) || !value.limitations.every(item => typeof item === "string")) {
    throw new TypeError("Invalid Shakeflake verification report structure.");
  }
  assertCountGroup(value.sourceEvidence.sourceIntegrity, ["matched", "mismatched", "notChecked", "missing"], "source integrity");
  assertCountGroup(value.sourceEvidence.contentSupport, ["supported", "contradicted", "inconclusive", "notReviewed", "missing"], "content support");
  const signature = value.signature;
  if (signature.cryptographicStatus === "not-checked" && signature.keyId !== null ||
      signature.cryptographicStatus !== "not-checked" && signature.keyId === null) {
    throw new TypeError("Inconsistent verification report signature evidence.");
  }
  const analysisStatus = value.analysis.status;
  const expectedOverall = analysisStatus === "incompatible"
    ? "incompatible"
    : analysisStatus === "not-reproduced" || signature.cryptographicStatus === "invalid" ||
      signature.keyTrust === "revoked" || signature.keyTrust === "untrusted" ||
      value.sourceEvidence.status === "conflicted"
      ? "failed"
      : analysisStatus === "reproduced" && signature.cryptographicStatus === "valid" &&
        signature.keyTrust === "trusted" && value.sourceEvidence.status === "supported" &&
        value.sourceEvidence.completeness === "complete"
        ? "verified"
        : "partially-verified";
  if (value.overallStatus !== expectedOverall) {
    throw new TypeError("Verification report overall status is inconsistent with its evidence.");
  }
  if (value.overallStatus === "incompatible" && analysisStatus !== "incompatible") {
    throw new TypeError("Verification report overall status conflicts with analysis status.");
  }
  if (value.overallStatus === "verified" &&
      (analysisStatus !== "reproduced" || signature.cryptographicStatus !== "valid" ||
       signature.keyTrust !== "trusted" || value.sourceEvidence.status !== "supported" ||
       value.sourceEvidence.completeness !== "complete")) {
    throw new TypeError("A verified report must have complete trusted evidence.");
  }
  if (value.overallStatus === "failed" &&
      analysisStatus !== "not-reproduced" && signature.cryptographicStatus !== "invalid" &&
      signature.keyTrust !== "revoked" && signature.keyTrust !== "untrusted" &&
      value.sourceEvidence.status !== "conflicted") {
    throw new TypeError("Verification report failed status has no corresponding failure evidence.");
  }
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Serialize a report into a versioned, canonical, integrity-checked envelope. */
export async function serializeArtifactVerificationReport(report: ArtifactVerificationReport): Promise<string> {
  validateReport(report);
  const payload = JSON.parse(JSON.stringify(report)) as ArtifactVerificationReport;
  const integrity = await fingerprintDatasetContent(payload);
  const envelope: VerificationReportEnvelope = {
    format: "shakeflake-verification-report",
    formatVersion: 1,
    payload,
    integrity
  };
  return canonicalizeDatasetContent(envelope);
}

/** Validate the versioned envelope, its report schema, and its semantic digest. */
export async function deserializeArtifactVerificationReport(serialized: string): Promise<ArtifactVerificationReport> {
  let parsed: unknown;
  try { parsed = JSON.parse(serialized); }
  catch { throw new TypeError("Shakeflake verification report must be valid JSON."); }
  if (!isRecord(parsed) || Object.keys(parsed).sort().join(",") !== "format,formatVersion,integrity,payload" || parsed.format !== "shakeflake-verification-report" || parsed.formatVersion !== 1) {
    throw new TypeError("Unsupported or invalid Shakeflake verification report envelope.");
  }
  if (typeof parsed.integrity !== "string" || !/^sha256:[0-9a-f]{64}$/.test(parsed.integrity)) {
    throw new TypeError("Invalid verification report integrity digest.");
  }
  validateReport(parsed.payload);
  const actual = await fingerprintDatasetContent(parsed.payload);
  if (actual !== parsed.integrity) throw new Error("Shakeflake verification report integrity check failed.");
  return deepFreeze(parsed.payload);
}
