import type { SignedArtifactVerificationReport } from "./verification-report-signature.js";
import { verifySignedArtifactVerificationReport } from "./verification-report-signature.js";

export type RegistryKeyTrust = "trusted" | "unknown" | "untrusted" | "revoked";
export interface VerificationKeyRecordInput {
  readonly keyId: string;
  readonly publicKey: CryptoKey;
  readonly trust: RegistryKeyTrust;
  readonly validFrom?: string;
  readonly validUntil?: string;
  readonly revokedAt?: string;
  readonly trustBeforeRevocation?: "trusted" | "unknown" | "untrusted";
  readonly revocationReason?: string;
}
export interface VerificationKeyRecord {
  readonly keyId: string;
  readonly publicKey: CryptoKey;
  readonly trust: RegistryKeyTrust;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly revokedAt: string | null;
  readonly trustBeforeRevocation: "trusted" | "unknown" | "untrusted" | null;
  readonly revocationReason: string | null;
}
export interface VerificationKeyRegistry {
  readonly size: number;
  get(keyId: string): VerificationKeyRecord | undefined;
  has(keyId: string): boolean;
  list(): readonly VerificationKeyRecord[];
}
export interface VerificationTrustPolicy {
  /** Time at which the relying party evaluates the key; not a signature timestamp. */
  readonly evaluatedAt?: string;
  /** current-state fails closed for every revoked key; historical permits only evaluations before revokedAt. */
  readonly revocationMode?: "current-state" | "effective-time";
  readonly requireTrusted?: boolean;
}
export interface KeyTrustEvaluation {
  readonly keyId: string;
  readonly trust: RegistryKeyTrust;
  readonly status: "trusted" | "unknown" | "untrusted" | "revoked" | "not-yet-valid" | "expired";
  readonly evaluatedAt: string;
  readonly limitations: readonly string[];
}
export type RegistrySignatureVerification =
  | { readonly status: "valid"; readonly keyId: string; readonly report: import("./verification-report.js").ArtifactVerificationReport; readonly trust: KeyTrustEvaluation }
  | { readonly status: "invalid"; readonly keyId: string; readonly trust: KeyTrustEvaluation }
  | { readonly status: "unknown-key"; readonly keyId: string }
  | { readonly status: "untrusted-key" | "revoked-key" | "outside-validity" | "trust-unknown"; readonly keyId: string; readonly trust: KeyTrustEvaluation };

function timestamp(value: string, label: string): string {
  if (!Number.isFinite(Date.parse(value)) || !/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    throw new TypeError(`${label} must be an ISO 8601 date-time.`);
  }
  return new Date(value).toISOString();
}
function validatePublicKey(key: CryptoKey): void {
  if (key.type !== "public" || key.algorithm.name !== "ECDSA" ||
      (key.algorithm as EcKeyAlgorithm).namedCurve !== "P-256" || !key.usages.includes("verify")) {
    throw new TypeError("Registry keys must be usable ECDSA P-256 public keys.");
  }
}
export function createVerificationKeyRegistry(inputs: readonly VerificationKeyRecordInput[]): VerificationKeyRegistry {
  const records = new Map<string, VerificationKeyRecord>();
  for (const input of inputs) {
    if (!input.keyId.trim()) throw new TypeError("Key ID must be non-empty.");
    if (records.has(input.keyId)) throw new Error(`Duplicate verification key ID: ${input.keyId}`);
    if (!["trusted", "unknown", "untrusted", "revoked"].includes(input.trust)) throw new TypeError("Invalid key trust state.");
    validatePublicKey(input.publicKey);
    const validFrom = input.validFrom ? timestamp(input.validFrom, "validFrom") : null;
    const validUntil = input.validUntil ? timestamp(input.validUntil, "validUntil") : null;
    const revokedAt = input.revokedAt ? timestamp(input.revokedAt, "revokedAt") : null;
    if (validFrom && validUntil && Date.parse(validFrom) >= Date.parse(validUntil)) throw new RangeError("validFrom must precede validUntil.");
    if (input.trust === "revoked" && !revokedAt) throw new TypeError("Revoked keys require revokedAt.");
    if (input.revokedAt && input.trust !== "revoked") throw new TypeError("revokedAt requires trust='revoked'.");
    if (input.trustBeforeRevocation && input.trust !== "revoked") throw new TypeError("trustBeforeRevocation is only valid for revoked keys.");
    records.set(input.keyId, Object.freeze({
      keyId: input.keyId, publicKey: input.publicKey, trust: input.trust,
      validFrom, validUntil, revokedAt,
      trustBeforeRevocation: input.trustBeforeRevocation ?? null,
      revocationReason: input.revocationReason?.trim() || null
    }));
  }
  const snapshot = Object.freeze([...records.values()]);
  return Object.freeze({
    size: records.size,
    get(keyId: string) { return records.get(keyId); },
    has(keyId: string) { return records.has(keyId); },
    list() { return snapshot; }
  });
}
export function evaluateVerificationKeyTrust(
  record: VerificationKeyRecord,
  policy: VerificationTrustPolicy = {}
): KeyTrustEvaluation {
  const evaluatedAt = timestamp(policy.evaluatedAt ?? new Date().toISOString(), "evaluatedAt");
  const time = Date.parse(evaluatedAt);
  let status: KeyTrustEvaluation["status"] = record.trust;
  if (record.trust === "revoked") {
    status = policy.revocationMode === "effective-time" && record.revokedAt && time < Date.parse(record.revokedAt)
      ? record.trustBeforeRevocation ?? "unknown"
      : "revoked";
  } else if (record.validFrom && time < Date.parse(record.validFrom)) status = "not-yet-valid";
  else if (record.validUntil && time >= Date.parse(record.validUntil)) status = "expired";
  return Object.freeze({
    keyId: record.keyId, trust: record.trust, status, evaluatedAt,
    limitations: Object.freeze([
      "The signed report format does not contain a trusted signing timestamp; validity is evaluated at the relying party's evaluation time.",
      "The registry is caller-maintained and does not provide certificate-chain validation, transparency, or authenticated revocation feeds."
    ])
  });
}
export async function verifySignedArtifactVerificationReportWithRegistry(
  signed: SignedArtifactVerificationReport,
  registry: VerificationKeyRegistry,
  policy: VerificationTrustPolicy = {}
): Promise<RegistrySignatureVerification> {
  const keyId = signed?.signature?.keyId;
  if (typeof keyId !== "string") throw new TypeError("Signed report must include a key ID.");
  const record = registry.get(keyId);
  if (!record) return { status: "unknown-key", keyId };
  const trust = evaluateVerificationKeyTrust(record, policy);
  const cryptographic = await verifySignedArtifactVerificationReport(signed, record.publicKey);
  if (cryptographic.status === "invalid") return { status: "invalid", keyId, trust };
  if (trust.status === "revoked") return { status: "revoked-key", keyId, trust };
  if (trust.status === "not-yet-valid" || trust.status === "expired") return { status: "outside-validity", keyId, trust };
  if (trust.status === "untrusted") return { status: "untrusted-key", keyId, trust };
  if (trust.status === "unknown" && policy.requireTrusted !== false) return { status: "trust-unknown", keyId, trust };
  return { status: "valid", keyId, report: cryptographic.report, trust };
}
