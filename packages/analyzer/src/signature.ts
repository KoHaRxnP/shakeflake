import type { AnalysisArtifact } from "./index.js";
import { deserializeAnalysisArtifact, serializeAnalysisArtifact } from "./index.js";

export interface SignedAnalysisArtifact {
  readonly format: "shakeflake-signed-analysis-artifact";
  readonly formatVersion: 1;
  readonly artifact: string;
  readonly signature: {
    readonly algorithm: "ECDSA-P256-SHA256";
    readonly keyId: string;
    readonly value: string;
  };
}
export type AnalysisArtifactSignatureVerification =
  | { readonly status: "valid"; readonly artifact: AnalysisArtifact; readonly keyId: string }
  | { readonly status: "invalid"; readonly keyId: string };

export async function signAnalysisArtifact(artifact: AnalysisArtifact, privateKey: CryptoKey, keyId: string): Promise<SignedAnalysisArtifact> {
  if (!keyId.trim()) throw new TypeError("Signature key ID must be non-empty.");
  if (privateKey.type !== "private" || privateKey.algorithm.name !== "ECDSA" ||
      (privateKey.algorithm as EcKeyAlgorithm).namedCurve !== "P-256" || !privateKey.usages.includes("sign")) {
    throw new TypeError("A usable ECDSA P-256 private key is required.");
  }
  const serialized = await serializeAnalysisArtifact(artifact);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(serialized));
  return Object.freeze({
    format: "shakeflake-signed-analysis-artifact",
    formatVersion: 1,
    artifact: serialized,
    signature: Object.freeze({ algorithm: "ECDSA-P256-SHA256", keyId, value: encodeBase64Url(new Uint8Array(signature)) })
  });
}

export async function verifySignedAnalysisArtifact(signed: SignedAnalysisArtifact, publicKey: CryptoKey): Promise<AnalysisArtifactSignatureVerification> {
  if (!isSignedArtifact(signed)) throw new TypeError("Invalid signed Shakeflake artifact envelope.");
  if (publicKey.type !== "public" || publicKey.algorithm.name !== "ECDSA" ||
      (publicKey.algorithm as EcKeyAlgorithm).namedCurve !== "P-256" || !publicKey.usages.includes("verify")) {
    throw new TypeError("A usable ECDSA P-256 public key is required.");
  }
  const artifact = await deserializeAnalysisArtifact(signed.artifact);
  let signature: Uint8Array<ArrayBuffer>;
  try { signature = decodeBase64Url(signed.signature.value); }
  catch { return { status: "invalid", keyId: signed.signature.keyId }; }
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, publicKey, signature, new TextEncoder().encode(signed.artifact)
  );
  return valid ? { status: "valid", artifact, keyId: signed.signature.keyId }
    : { status: "invalid", keyId: signed.signature.keyId };
}

function isSignedArtifact(value: unknown): value is SignedAnalysisArtifact {
  if (value === null || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (item.format !== "shakeflake-signed-analysis-artifact" || item.formatVersion !== 1 ||
      typeof item.artifact !== "string" || item.signature === null || typeof item.signature !== "object") return false;
  const signature = item.signature as Record<string, unknown>;
  return signature.algorithm === "ECDSA-P256-SHA256" && typeof signature.keyId === "string" &&
    signature.keyId.trim().length > 0 && typeof signature.value === "string" && /^[A-Za-z0-9_-]+$/.test(signature.value);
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
