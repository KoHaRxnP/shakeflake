import type { AnalysisArtifact, AnalysisArtifactVerification, AnalysisRuntimeIdentity } from "./index.js";
import { verifyAnalysisArtifact } from "./index.js";

export type SignatureTrustState = "trusted" | "unknown" | "untrusted" | "revoked";
export interface ArtifactSignatureEvidence {
  readonly cryptographicStatus: "valid" | "invalid" | "not-checked";
  readonly keyId: string | null;
  /** Supplied by the caller's key policy; never inferred from signature validity. */
  readonly keyTrust: SignatureTrustState;
}
export interface ArtifactVerificationReport {
  readonly schemaVersion: 1;
  readonly artifactFormat: "shakeflake-analysis-artifact";
  readonly verifiedAt: string;
  readonly verifierVersion: string;
  readonly analysis: AnalysisArtifactVerification;
  readonly signature: ArtifactSignatureEvidence;
  readonly overallStatus: "verified" | "partially-verified" | "failed" | "incompatible";
  readonly limitations: readonly string[];
}
export interface CreateArtifactVerificationReportOptions {
  readonly parserVersion: string;
  readonly runtime?: AnalysisRuntimeIdentity;
  readonly verifierVersion: string;
  readonly verifiedAt?: string;
  readonly signature?: ArtifactSignatureEvidence;
}

/**
 * Produces a separate, immutable verification report. Key trust is an explicit
 * caller policy input; cryptographic validity alone never upgrades it.
 */
export async function createArtifactVerificationReport(
  artifact: AnalysisArtifact,
  context: Parameters<typeof verifyAnalysisArtifact>[1],
  options: CreateArtifactVerificationReportOptions
): Promise<ArtifactVerificationReport> {
  if (!options.verifierVersion.trim()) throw new TypeError("Verifier version must be non-empty.");
  const verifiedAt = options.verifiedAt ?? new Date().toISOString();
  if (!/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?(?:Z|[+-]\\d{2}:\\d{2})$/.test(verifiedAt) || !Number.isFinite(Date.parse(verifiedAt))) {
    throw new TypeError("Verification timestamp must be an ISO 8601 date-time.");
  }
  if (options.signature) {
    const { cryptographicStatus, keyId, keyTrust } = options.signature;
    if (!["valid", "invalid", "not-checked"].includes(cryptographicStatus)) throw new TypeError("Invalid signature cryptographic status.");
    if (!["trusted", "unknown", "untrusted", "revoked"].includes(keyTrust)) throw new TypeError("Invalid signature key trust state.");
    if (keyId !== null && (typeof keyId !== "string" || keyId.trim().length === 0)) throw new TypeError("Signature key ID must be null or non-empty.");
    if (cryptographicStatus === "not-checked" && keyId !== null) throw new TypeError("Unchecked signatures cannot claim a key ID.");
    if (cryptographicStatus !== "not-checked" && keyId === null) throw new TypeError("Checked signatures require a key ID.");
  }
  const analysis = await verifyAnalysisArtifact(artifact, context, {
    parserVersion: options.parserVersion,
    ...(options.runtime ? { runtime: options.runtime } : {})
  });
  const signature: ArtifactSignatureEvidence = Object.freeze(options.signature
    ? { ...options.signature }
    : { cryptographicStatus: "not-checked", keyId: null, keyTrust: "unknown" });
  const limitations = [
    "Package versions are caller-declared and are not binary build attestations.",
    "Dataset provenance claims are not independently authenticated by this report.",
    "Signature key trust and revocation are caller-supplied policy decisions."
  ];
  const overallStatus = analysis.status === "incompatible"
    ? "incompatible" as const
    : analysis.status === "not-reproduced" || signature.cryptographicStatus === "invalid" || signature.keyTrust === "revoked" || signature.keyTrust === "untrusted"
      ? "failed" as const
      : analysis.status === "reproduced" && signature.cryptographicStatus === "valid" && signature.keyTrust === "trusted"
        ? "verified" as const
        : "partially-verified" as const;
  return Object.freeze({
    schemaVersion: 1,
    artifactFormat: "shakeflake-analysis-artifact",
    verifiedAt: new Date(verifiedAt).toISOString(),
    verifierVersion: options.verifierVersion,
    analysis,
    signature,
    overallStatus,
    limitations: Object.freeze(limitations)
  });
}
