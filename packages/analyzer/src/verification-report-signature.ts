import type { ArtifactVerificationReport } from "./verification-report.js";
import {
  deserializeArtifactVerificationReport,
  serializeArtifactVerificationReport
} from "./verification-report-serialization.js";

export interface SignedArtifactVerificationReport {
  readonly format: "shakeflake-signed-verification-report";
  readonly formatVersion: 1;
  readonly report: string;
  readonly signature: {
    readonly algorithm: "ECDSA-P256-SHA256";
    readonly keyId: string;
    readonly value: string;
  };
}
export type VerificationReportSignatureVerification =
  | { readonly status: "valid"; readonly report: ArtifactVerificationReport; readonly keyId: string }
  | { readonly status: "invalid"; readonly keyId: string };

function assertPrivateKey(key: CryptoKey): void {
  if (key.type !== "private" || key.algorithm.name !== "ECDSA" ||
      (key.algorithm as EcKeyAlgorithm).namedCurve !== "P-256" || !key.usages.includes("sign")) {
    throw new TypeError("A usable ECDSA P-256 private key is required.");
  }
}
function assertPublicKey(key: CryptoKey): void {
  if (key.type !== "public" || key.algorithm.name !== "ECDSA" ||
      (key.algorithm as EcKeyAlgorithm).namedCurve !== "P-256" || !key.usages.includes("verify")) {
    throw new TypeError("A usable ECDSA P-256 public key is required.");
  }
}
function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new TypeError("Invalid base64url signature.");
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
function isSignedReport(value: unknown): value is SignedArtifactVerificationReport {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (item.format !== "shakeflake-signed-verification-report" || item.formatVersion !== 1 ||
      typeof item.report !== "string" || !item.signature || typeof item.signature !== "object") return false;
  const signature = item.signature as Record<string, unknown>;
  return signature.algorithm === "ECDSA-P256-SHA256" &&
    typeof signature.keyId === "string" && !!signature.keyId.trim() &&
    typeof signature.value === "string" && /^[A-Za-z0-9_-]+$/.test(signature.value);
}

/** Sign the exact canonical serialized verification report with a caller-owned key. */
export async function signArtifactVerificationReport(
  report: ArtifactVerificationReport,
  privateKey: CryptoKey,
  keyId: string
): Promise<SignedArtifactVerificationReport> {
  if (!keyId.trim()) throw new TypeError("Signature key ID must be non-empty.");
  assertPrivateKey(privateKey);
  const serialized = await serializeArtifactVerificationReport(report);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(serialized)
  );
  return Object.freeze({
    format: "shakeflake-signed-verification-report",
    formatVersion: 1,
    report: serialized,
    signature: Object.freeze({
      algorithm: "ECDSA-P256-SHA256",
      keyId,
      value: encodeBase64Url(new Uint8Array(signature))
    })
  });
}

/**
 * Verify the signature over the exact report bytes before parsing or checking
 * report integrity. Invalid signatures return a result instead of exposing
 * payload parsing errors for unauthenticated content.
 */
export async function verifySignedArtifactVerificationReport(
  signed: SignedArtifactVerificationReport,
  publicKey: CryptoKey
): Promise<VerificationReportSignatureVerification> {
  if (!isSignedReport(signed)) throw new TypeError("Invalid signed Shakeflake verification report envelope.");
  assertPublicKey(publicKey);
  let signature: Uint8Array<ArrayBuffer>;
  try { signature = decodeBase64Url(signed.signature.value); }
  catch { return { status: "invalid", keyId: signed.signature.keyId }; }
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, publicKey, signature, new TextEncoder().encode(signed.report)
  );
  if (!valid) return { status: "invalid", keyId: signed.signature.keyId };
  const report = await deserializeArtifactVerificationReport(signed.report);
  return { status: "valid", report, keyId: signed.signature.keyId };
}
