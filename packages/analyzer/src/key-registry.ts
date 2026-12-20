import type { SignedArtifactVerificationReport } from "./verification-report-signature.js";
import { verifySignedArtifactVerificationReport } from "./verification-report-signature.js";

export type RegistryKeyTrust = "trusted" | "unknown" | "untrusted" | "revoked";
export type VerificationKeyPurpose = "analysis-artifact-signing" | "verification-report-signing" | "registry-checkpoint-signing";
export interface VerificationKeyRecordInput {
  readonly keyId: string;
  readonly publicKey: CryptoKey;
  readonly purposes: readonly VerificationKeyPurpose[];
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
  readonly purposes: readonly VerificationKeyPurpose[];
}
export interface KeyRegistryEvent {
  readonly type: "key-rotated" | "key-revoked";
  readonly keyId: string;
  readonly replacementKeyId: string | null;
  readonly occurredAt: string;
  readonly reason: string | null;
}
export interface KeyRegistryHistoryVerification {
  readonly status: "valid" | "invalid";
  readonly eventCount: number;
  readonly issues: readonly string[];
}
export interface VerificationKeyRegistry {
  readonly size: number;
  get(keyId: string): VerificationKeyRecord | undefined;
  has(keyId: string): boolean;
  list(): readonly VerificationKeyRecord[];
  history(): readonly KeyRegistryEvent[];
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
  | { readonly status: "untrusted-key" | "revoked-key" | "outside-validity" | "trust-unknown" | "wrong-purpose"; readonly keyId: string; readonly trust: KeyTrustEvaluation };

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
export function createVerificationKeyRegistry(
  inputs: readonly VerificationKeyRecordInput[],
  history: readonly KeyRegistryEvent[] = []
): VerificationKeyRegistry {
  const records = new Map<string, VerificationKeyRecord>();
  for (const input of inputs) {
    if (!input.keyId.trim()) throw new TypeError("Key ID must be non-empty.");
    if (records.has(input.keyId)) throw new Error(`Duplicate verification key ID: ${input.keyId}`);
    if (!["trusted", "unknown", "untrusted", "revoked"].includes(input.trust)) throw new TypeError("Invalid key trust state.");
    validatePublicKey(input.publicKey);
    const allowedPurposes = new Set<VerificationKeyPurpose>(["analysis-artifact-signing", "verification-report-signing", "registry-checkpoint-signing"]);
    if (!Array.isArray(input.purposes) || input.purposes.length === 0 ||
        input.purposes.some(purpose => !allowedPurposes.has(purpose)) ||
        new Set(input.purposes).size !== input.purposes.length) {
      throw new TypeError("Each verification key must declare one or more unique supported purposes.");
    }
    const validFrom = input.validFrom ? timestamp(input.validFrom, "validFrom") : null;
    const validUntil = input.validUntil ? timestamp(input.validUntil, "validUntil") : null;
    const revokedAt = input.revokedAt ? timestamp(input.revokedAt, "revokedAt") : null;
    if (validFrom && validUntil && Date.parse(validFrom) >= Date.parse(validUntil)) throw new RangeError("validFrom must precede validUntil.");
    if (input.trust === "revoked" && !revokedAt) throw new TypeError("Revoked keys require revokedAt.");
    if (input.revokedAt && input.trust !== "revoked") throw new TypeError("revokedAt requires trust='revoked'.");
    if (input.trustBeforeRevocation && input.trust !== "revoked") throw new TypeError("trustBeforeRevocation is only valid for revoked keys.");
    records.set(input.keyId, Object.freeze({
      keyId: input.keyId, publicKey: input.publicKey, purposes: Object.freeze([...input.purposes]), trust: input.trust,
      validFrom, validUntil, revokedAt,
      trustBeforeRevocation: input.trustBeforeRevocation ?? null,
      revocationReason: input.revocationReason?.trim() || null
    }));
  }
  const snapshot = Object.freeze([...records.values()]);
  const historySnapshot = Object.freeze(history.map(event => {
    if (!["key-rotated", "key-revoked"].includes(event.type) || !records.has(event.keyId) ||
        (event.replacementKeyId !== null && !records.has(event.replacementKeyId))) {
      throw new TypeError("Invalid key registry history event.");
    }
    return Object.freeze({
      ...event,
      occurredAt: timestamp(event.occurredAt, "history.occurredAt"),
      reason: event.reason?.trim() || null
    });
  }));
  return Object.freeze({
    size: records.size,
    get(keyId: string) { return records.get(keyId); },
    has(keyId: string) { return records.has(keyId); },
    list() { return snapshot; },
    history() { return historySnapshot; }
  });
}
/** Validate lifecycle history against the current registry snapshot. This is semantic consistency checking, not authenticity verification. */
export function verifyVerificationKeyRegistryHistory(
  registry: VerificationKeyRegistry
): KeyRegistryHistoryVerification {
  const issues: string[] = [];
  const history = registry.history();
  let previousTime = Number.NEGATIVE_INFINITY;
  const lifecycleKeys = new Set<string>();
  for (let index = 0; index < history.length; index++) {
    const event = history[index]!;
    const eventTime = Date.parse(event.occurredAt);
    if (!Number.isFinite(eventTime)) {
      issues.push(`Event ${index} has an invalid timestamp.`);
      continue;
    }
    if (eventTime < previousTime) issues.push(`Event ${index} is out of chronological order.`);
    previousTime = eventTime;
    const key = registry.get(event.keyId);
    if (!key) {
      issues.push(`Event ${index} references missing key '${event.keyId}'.`);
      continue;
    }
    if (lifecycleKeys.has(event.keyId)) issues.push(`Key '${event.keyId}' has multiple lifecycle events that revoke it.`);
    lifecycleKeys.add(event.keyId);
    if (key.trust !== "revoked" || key.revokedAt !== new Date(eventTime).toISOString()) {
      issues.push(`Lifecycle event ${index} does not match the key's current revocation state.`);
    }
    if (event.type === "key-rotated") {
      const replacement = event.replacementKeyId ? registry.get(event.replacementKeyId) : undefined;
      if (!event.replacementKeyId || event.replacementKeyId === event.keyId || !replacement) {
        issues.push(`Rotation event ${index} must reference an existing, distinct replacement key.`);
      } else {
        if (replacement.purposes.length !== key.purposes.length ||
            key.purposes.some(purpose => !replacement.purposes.includes(purpose))) {
          issues.push(`Rotation event ${index} changes the key purpose set.`);
        }
        if (replacement.validFrom && Date.parse(replacement.validFrom) > eventTime) {
          issues.push(`Rotation event ${index} predates the replacement key's validity window.`);
        }
      }
    } else if (event.replacementKeyId !== null) {
      issues.push(`Revocation event ${index} must not declare a replacement key.`);
    }
  }
  return Object.freeze({
    status: issues.length === 0 ? "valid" : "invalid",
    eventCount: history.length,
    issues: Object.freeze(issues)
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
  }
  if (status !== "revoked" && record.validFrom && time < Date.parse(record.validFrom)) status = "not-yet-valid";
  else if (status !== "revoked" && record.validUntil && time >= Date.parse(record.validUntil)) status = "expired";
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
  if (!record.purposes.includes("verification-report-signing")) return { status: "wrong-purpose", keyId, trust };
  const cryptographic = await verifySignedArtifactVerificationReport(signed, record.publicKey);
  if (cryptographic.status === "invalid") return { status: "invalid", keyId, trust };
  if (trust.status === "revoked") return { status: "revoked-key", keyId, trust };
  if (trust.status === "not-yet-valid" || trust.status === "expired") return { status: "outside-validity", keyId, trust };
  if (trust.status === "untrusted") return { status: "untrusted-key", keyId, trust };
  if (trust.status === "unknown" && policy.requireTrusted !== false) return { status: "trust-unknown", keyId, trust };
  return { status: "valid", keyId, report: cryptographic.report, trust };
}


interface PersistedVerificationKeyRecord {
  readonly keyId: string;
  readonly algorithm: "ECDSA-P256";
  readonly publicKeySpki: string;
  readonly purposes: readonly VerificationKeyPurpose[];
  readonly trust: RegistryKeyTrust;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly revokedAt: string | null;
  readonly trustBeforeRevocation: "trusted" | "unknown" | "untrusted" | null;
  readonly revocationReason: string | null;
}
interface VerificationKeyRegistryEnvelope {
  readonly format: "shakeflake-verification-key-registry";
  readonly formatVersion: 1;
  readonly records: readonly PersistedVerificationKeyRecord[];
  readonly history: readonly KeyRegistryEvent[];
  readonly integrity: string;
}
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new TypeError("Invalid base64url public key.");
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
function canonicalRegistryPayload(records: readonly PersistedVerificationKeyRecord[], history: readonly KeyRegistryEvent[]): string {
  const canonicalRecords = [...records]
    .sort((a, b) => a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0)
    .map(item => ({
      keyId: item.keyId, algorithm: item.algorithm, publicKeySpki: item.publicKeySpki, purposes: [...item.purposes].sort(),
      trust: item.trust, validFrom: item.validFrom, validUntil: item.validUntil,
      revokedAt: item.revokedAt, trustBeforeRevocation: item.trustBeforeRevocation,
      revocationReason: item.revocationReason
    }));
  const canonicalHistory = history.map(event => ({
    type: event.type, keyId: event.keyId, replacementKeyId: event.replacementKeyId,
    occurredAt: event.occurredAt, reason: event.reason
  }));
  return JSON.stringify({ records: canonicalRecords, history: canonicalHistory });
}
async function digestText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return "sha256:" + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Export a registry snapshot. Public keys must be exportable; private keys are never accepted or serialized. */
export async function serializeVerificationKeyRegistry(registry: VerificationKeyRegistry): Promise<string> {
  const records: PersistedVerificationKeyRecord[] = [];
  for (const record of registry.list()) {
    let spki: ArrayBuffer;
    try {
      spki = await crypto.subtle.exportKey("spki", record.publicKey);
    } catch {
      throw new TypeError(`Public key '${record.keyId}' is not exportable; registry persistence requires an exportable public key.`);
    }
    records.push(Object.freeze({
      keyId: record.keyId, algorithm: "ECDSA-P256", purposes: record.purposes,
      publicKeySpki: base64UrlEncode(new Uint8Array(spki)),
      trust: record.trust, validFrom: record.validFrom, validUntil: record.validUntil,
      revokedAt: record.revokedAt, trustBeforeRevocation: record.trustBeforeRevocation,
      revocationReason: record.revocationReason
    }));
  }
  records.sort((a, b) => a.keyId.localeCompare(b.keyId));
  const history = registry.history();
  const payload = canonicalRegistryPayload(records, history);
  const envelope: VerificationKeyRegistryEnvelope = {
    format: "shakeflake-verification-key-registry",
    formatVersion: 1,
    records,
    history,
    integrity: await digestText(payload)
  };
  return JSON.stringify(envelope);
}

/** Restore public keys from a validated registry snapshot. Restored keys have verify-only usage. */
export async function deserializeVerificationKeyRegistry(serialized: string): Promise<VerificationKeyRegistry> {
  let value: unknown;
  try { value = JSON.parse(serialized); }
  catch { throw new TypeError("Verification key registry must be valid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid verification key registry envelope.");
  const envelope = value as Record<string, unknown>;
  if (envelope.format !== "shakeflake-verification-key-registry" || envelope.formatVersion !== 1) {
    throw new TypeError("Unsupported verification key registry format or version.");
  }
  if (!Array.isArray(envelope.records) || !Array.isArray(envelope.history) || typeof envelope.integrity !== "string" ||
      Object.keys(envelope).sort().join(",") !== "format,formatVersion,history,integrity,records") {
    throw new TypeError("Malformed verification key registry envelope.");
  }
  const persisted = envelope.records as PersistedVerificationKeyRecord[];
  const ids = new Set<string>();
  for (const item of persisted) {
    const expectedKeys = ["algorithm", "keyId", "publicKeySpki", "purposes", "trust", "validFrom", "validUntil", "revokedAt", "trustBeforeRevocation", "revocationReason"];
    if (!item || typeof item !== "object" || Object.keys(item).sort().join(",") !== expectedKeys.sort().join(",") ||
        item.algorithm !== "ECDSA-P256" ||
        typeof item.keyId !== "string" || !item.keyId.trim() || ids.has(item.keyId) ||
        typeof item.publicKeySpki !== "string" || !item.publicKeySpki ||
        !Array.isArray(item.purposes) || item.purposes.length === 0 ||
        item.purposes.some(p => !["analysis-artifact-signing", "verification-report-signing", "registry-checkpoint-signing"].includes(p)) || new Set(item.purposes).size !== item.purposes.length ||
        !["trusted", "unknown", "untrusted", "revoked"].includes(item.trust) ||
        ![null, "trusted", "unknown", "untrusted"].includes(item.trustBeforeRevocation) ||
        ![null, "string"].includes(item.validFrom === null ? null : typeof item.validFrom) ||
        ![null, "string"].includes(item.validUntil === null ? null : typeof item.validUntil) ||
        ![null, "string"].includes(item.revokedAt === null ? null : typeof item.revokedAt) ||
        ![null, "string"].includes(item.revocationReason === null ? null : typeof item.revocationReason)) {
      throw new TypeError("Malformed or duplicate verification key record.");
    }
    ids.add(item.keyId);
  }
  const history = envelope.history as KeyRegistryEvent[];
  for (const event of history) {
    if (!event || typeof event !== "object" ||
        Object.keys(event).sort().join(",") !== "keyId,occurredAt,reason,replacementKeyId,type" ||
        !["key-rotated", "key-revoked"].includes(event.type) ||
        typeof event.keyId !== "string" ||
        !(event.replacementKeyId === null || typeof event.replacementKeyId === "string") ||
        typeof event.occurredAt !== "string" ||
        !(event.reason === null || typeof event.reason === "string")) {
      throw new TypeError("Malformed key registry history event.");
    }
  }
  const expected = await digestText(canonicalRegistryPayload(persisted, history));
  if (expected !== envelope.integrity) throw new Error("Verification key registry integrity check failed.");
  const inputs: VerificationKeyRecordInput[] = [];
  for (const item of persisted) {
    const publicKey = await crypto.subtle.importKey(
      "spki", base64UrlDecode(item.publicKeySpki),
      { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]
    );
    inputs.push({
      keyId: item.keyId, publicKey, purposes: item.purposes, trust: item.trust,
      ...(item.validFrom ? { validFrom: item.validFrom } : {}),
      ...(item.validUntil ? { validUntil: item.validUntil } : {}),
      ...(item.revokedAt ? { revokedAt: item.revokedAt } : {}),
      ...(item.trustBeforeRevocation ? { trustBeforeRevocation: item.trustBeforeRevocation } : {}),
      ...(item.revocationReason ? { revocationReason: item.revocationReason } : {})
    });
  }
  return createVerificationKeyRegistry(inputs, history);
}

/** Return a new registry snapshot with the old key revoked and its replacement added. */
export function rotateVerificationKey(
  registry: VerificationKeyRegistry,
  oldKeyId: string,
  replacement: VerificationKeyRecordInput,
  options: { readonly rotatedAt: string; readonly reason?: string }
): VerificationKeyRegistry {
  const old = registry.get(oldKeyId);
  if (!old) throw new Error(`Cannot rotate unknown key: ${oldKeyId}`);
  if (old.trust === "revoked") throw new Error(`Cannot rotate already revoked key: ${oldKeyId}`);
  if (oldKeyId === replacement.keyId || registry.has(replacement.keyId)) {
    throw new Error("Replacement key ID must be new and unique.");
  }
  const rotatedAt = timestamp(options.rotatedAt, "rotatedAt");
  const latestEvent = registry.history().at(-1);
  if (latestEvent && Date.parse(rotatedAt) < Date.parse(latestEvent.occurredAt)) {
    throw new RangeError("Rotation time cannot precede the latest lifecycle event.");
  }
  if (old.purposes.length !== replacement.purposes.length ||
      old.purposes.some(purpose => !replacement.purposes.includes(purpose))) {
    throw new TypeError("Replacement key must preserve the old key purpose set; privilege changes require a separate explicit migration.");
  }
  const retained: VerificationKeyRecordInput[] = registry.list()
    .filter(record => record.keyId !== oldKeyId)
    .map(record => ({
      keyId: record.keyId, publicKey: record.publicKey, purposes: record.purposes, trust: record.trust,
      ...(record.validFrom ? { validFrom: record.validFrom } : {}),
      ...(record.validUntil ? { validUntil: record.validUntil } : {}),
      ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
      ...(record.trustBeforeRevocation ? { trustBeforeRevocation: record.trustBeforeRevocation } : {}),
      ...(record.revocationReason ? { revocationReason: record.revocationReason } : {})
    }));
  retained.push({
    keyId: old.keyId, publicKey: old.publicKey, purposes: old.purposes, trust: "revoked",
    ...(old.validFrom ? { validFrom: old.validFrom } : {}),
    ...(old.validUntil ? { validUntil: old.validUntil } : {}),
    revokedAt: rotatedAt,
    trustBeforeRevocation: old.trust,
    revocationReason: options.reason ?? "Superseded by key rotation."
  });
  retained.push(replacement);
  const history = [...registry.history(), Object.freeze({
    type: "key-rotated" as const,
    keyId: oldKeyId,
    replacementKeyId: replacement.keyId,
    occurredAt: rotatedAt,
    reason: options.reason?.trim() || "Superseded by key rotation."
  })];
  return createVerificationKeyRegistry(retained, history);
}


/** Revoke a key in a new immutable registry snapshot and append an audit event. */
export function revokeVerificationKey(
  registry: VerificationKeyRegistry,
  keyId: string,
  options: { readonly revokedAt: string; readonly reason?: string }
): VerificationKeyRegistry {
  const current = registry.get(keyId);
  if (!current) throw new Error(`Cannot revoke unknown key: ${keyId}`);
  if (current.trust === "revoked") throw new Error(`Key is already revoked: ${keyId}`);
  const revokedAt = timestamp(options.revokedAt, "revokedAt");
  const latestEvent = registry.history().at(-1);
  if (latestEvent && Date.parse(revokedAt) < Date.parse(latestEvent.occurredAt)) {
    throw new RangeError("Revocation time cannot precede the latest lifecycle event.");
  }
  const priorTrust: "trusted" | "unknown" | "untrusted" = current.trust;
  const reason = options.reason?.trim() || "Revoked by registry administrator.";
  const records: VerificationKeyRecordInput[] = registry.list().map(record => record.keyId === keyId
    ? {
        keyId: record.keyId, publicKey: record.publicKey, purposes: record.purposes,
        trust: "revoked" as const,
        ...(record.validFrom ? { validFrom: record.validFrom } : {}),
        ...(record.validUntil ? { validUntil: record.validUntil } : {}),
        revokedAt, trustBeforeRevocation: priorTrust, revocationReason: reason
      }
    : {
        keyId: record.keyId, publicKey: record.publicKey, purposes: record.purposes, trust: record.trust,
        ...(record.validFrom ? { validFrom: record.validFrom } : {}),
        ...(record.validUntil ? { validUntil: record.validUntil } : {}),
        ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
        ...(record.trustBeforeRevocation ? { trustBeforeRevocation: record.trustBeforeRevocation } : {}),
        ...(record.revocationReason ? { revocationReason: record.revocationReason } : {})
      });
  const history = [...registry.history(), {
    type: "key-revoked" as const, keyId, replacementKeyId: null, occurredAt: revokedAt, reason
  }];
  return createVerificationKeyRegistry(records, history);
}


export interface SignedVerificationKeyRegistryCheckpoint {
  readonly format: "shakeflake-verification-key-registry-checkpoint";
  readonly formatVersion: 1;
  readonly registryDigest: string;
  readonly historyCount: number;
  readonly createdAt: string;
  readonly signerKeyId: string;
  readonly previousCheckpointDigest: string | null;
  readonly signature: string;
}
export type RegistryCheckpointVerification =
  | { readonly status: "valid"; readonly checkpointDigest: string; readonly registryDigest: string }
  | { readonly status: "invalid-signature" | "registry-mismatch" | "chain-mismatch"; readonly checkpointDigest: string | null };

/** Canonical bytes signed by the checkpoint authority. */
function checkpointPayload(checkpoint: Omit<SignedVerificationKeyRegistryCheckpoint, "signature">): string {
  return JSON.stringify({
    format: checkpoint.format,
    formatVersion: checkpoint.formatVersion,
    registryDigest: checkpoint.registryDigest,
    historyCount: checkpoint.historyCount,
    createdAt: checkpoint.createdAt,
    signerKeyId: checkpoint.signerKeyId,
    previousCheckpointDigest: checkpoint.previousCheckpointDigest
  });
}
function checkpointDigestPayload(checkpoint: SignedVerificationKeyRegistryCheckpoint): string {
  return JSON.stringify({
    ...JSON.parse(checkpointPayload(checkpoint)),
    signature: checkpoint.signature
  });
}

/**
 * Create a detached, signed checkpoint of the exact persisted registry snapshot.
 * Store the returned checkpoint independently (for example, in a separately
 * controlled audit system); storing it beside the registry alone is not an anchor.
 */
export async function createVerificationKeyRegistryCheckpoint(
  registry: VerificationKeyRegistry,
  privateKey: CryptoKey,
  signerKeyId: string,
  options: { readonly createdAt: string; readonly previousCheckpointDigest?: string | null }
): Promise<SignedVerificationKeyRegistryCheckpoint> {
  if (privateKey.type !== "private" || privateKey.algorithm.name !== "ECDSA" ||
      (privateKey.algorithm as EcKeyAlgorithm).namedCurve !== "P-256" ||
      !privateKey.usages.includes("sign")) {
    throw new TypeError("Checkpoint signing requires an ECDSA P-256 private key with sign usage.");
  }
  if (typeof signerKeyId !== "string" || !signerKeyId.trim()) throw new TypeError("Checkpoint signer key ID must be non-empty.");
  const historyVerification = verifyVerificationKeyRegistryHistory(registry);
  if (historyVerification.status !== "valid") {
    throw new Error("Cannot checkpoint a registry with inconsistent lifecycle history.");
  }
  const createdAt = timestamp(options.createdAt, "createdAt");
  const previous = options.previousCheckpointDigest ?? null;
  if (previous !== null && !/^sha256:[0-9a-f]{64}$/.test(previous)) {
    throw new TypeError("previousCheckpointDigest must be a SHA-256 checkpoint digest or null.");
  }
  const serializedRegistry = await serializeVerificationKeyRegistry(registry);
  const unsigned = {
    format: "shakeflake-verification-key-registry-checkpoint" as const,
    formatVersion: 1 as const,
    registryDigest: await digestText(serializedRegistry),
    historyCount: registry.history().length,
    createdAt,
    signerKeyId: signerKeyId.trim(),
    previousCheckpointDigest: previous
  };
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(checkpointPayload(unsigned))
  );
  return Object.freeze({ ...unsigned, signature: base64UrlEncode(new Uint8Array(signature)) });
}

/**
 * Verify the checkpoint signature, exact registry snapshot digest, and optionally
 * its predecessor link. The caller must obtain the checkpoint from an independent
 * trust domain for it to function as an external anchor.
 */
export async function verifyVerificationKeyRegistryCheckpoint(
  checkpoint: SignedVerificationKeyRegistryCheckpoint,
  registry: VerificationKeyRegistry,
  publicKey: CryptoKey,
  options: { readonly expectedPreviousCheckpointDigest?: string | null } = {}
): Promise<RegistryCheckpointVerification> {
  if (!checkpoint || checkpoint.format !== "shakeflake-verification-key-registry-checkpoint" ||
      checkpoint.formatVersion !== 1 || typeof checkpoint.signerKeyId !== "string" ||
      !checkpoint.signerKeyId.trim() || !Number.isSafeInteger(checkpoint.historyCount) ||
      checkpoint.historyCount < 0 || typeof checkpoint.registryDigest !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(checkpoint.registryDigest) ||
      !(checkpoint.previousCheckpointDigest === null ||
        (typeof checkpoint.previousCheckpointDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(checkpoint.previousCheckpointDigest))) ||
      typeof checkpoint.signature !== "string" || !/^[A-Za-z0-9_-]+$/.test(checkpoint.signature)) {
    throw new TypeError("Malformed verification key registry checkpoint.");
  }
  if (Object.keys(checkpoint).sort().join(",") !==
      "createdAt,format,formatVersion,historyCount,previousCheckpointDigest,registryDigest,signature,signerKeyId") {
    throw new TypeError("Checkpoint contains unsupported fields.");
  }
  timestamp(checkpoint.createdAt, "checkpoint.createdAt");
  validatePublicKey(publicKey);
  const checkpointDigest = await digestText(checkpointDigestPayload(checkpoint));
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, publicKey,
    base64UrlDecode(checkpoint.signature), new TextEncoder().encode(checkpointPayload(checkpoint))
  );
  if (!valid) return { status: "invalid-signature", checkpointDigest };
  if (options.expectedPreviousCheckpointDigest !== undefined &&
      checkpoint.previousCheckpointDigest !== options.expectedPreviousCheckpointDigest) {
    return { status: "chain-mismatch", checkpointDigest };
  }
  const serializedRegistry = await serializeVerificationKeyRegistry(registry);
  const registryDigest = await digestText(serializedRegistry);
  if (checkpoint.registryDigest !== registryDigest || checkpoint.historyCount !== registry.history().length) {
    return { status: "registry-mismatch", checkpointDigest };
  }
  return { status: "valid", checkpointDigest, registryDigest };
}


/** Serialize a signed checkpoint with a stable field order for durable storage. */
export function serializeVerificationKeyRegistryCheckpoint(
  checkpoint: SignedVerificationKeyRegistryCheckpoint
): string {
  validateCheckpointShape(checkpoint);
  return JSON.stringify({
    format: checkpoint.format,
    formatVersion: checkpoint.formatVersion,
    registryDigest: checkpoint.registryDigest,
    historyCount: checkpoint.historyCount,
    createdAt: timestamp(checkpoint.createdAt, "checkpoint.createdAt"),
    signerKeyId: checkpoint.signerKeyId,
    previousCheckpointDigest: checkpoint.previousCheckpointDigest,
    signature: checkpoint.signature
  });
}

function validateCheckpointShape(value: unknown): asserts value is SignedVerificationKeyRegistryCheckpoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Malformed verification key registry checkpoint.");
  }
  const item = value as Record<string, unknown>;
  if (Object.keys(item).sort().join(",") !==
      "createdAt,format,formatVersion,historyCount,previousCheckpointDigest,registryDigest,signature,signerKeyId" ||
      item.format !== "shakeflake-verification-key-registry-checkpoint" || item.formatVersion !== 1 ||
      typeof item.registryDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(item.registryDigest) ||
      !Number.isSafeInteger(item.historyCount) || (item.historyCount as number) < 0 ||
      typeof item.signerKeyId !== "string" || !item.signerKeyId.trim() ||
      !(item.previousCheckpointDigest === null ||
        (typeof item.previousCheckpointDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(item.previousCheckpointDigest))) ||
      typeof item.signature !== "string" || !/^[A-Za-z0-9_-]+$/.test(item.signature)) {
    throw new TypeError("Malformed verification key registry checkpoint.");
  }
  timestamp(item.createdAt as string, "checkpoint.createdAt");
}

/** Restore and freeze a signed checkpoint. Cryptographic verification remains a separate operation. */
export function deserializeVerificationKeyRegistryCheckpoint(
  serialized: string
): SignedVerificationKeyRegistryCheckpoint {
  let value: unknown;
  try { value = JSON.parse(serialized); }
  catch { throw new TypeError("Verification key registry checkpoint must be valid JSON."); }
  validateCheckpointShape(value);
  return Object.freeze({
    format: value.format,
    formatVersion: value.formatVersion,
    registryDigest: value.registryDigest,
    historyCount: value.historyCount,
    createdAt: timestamp(value.createdAt, "checkpoint.createdAt"),
    signerKeyId: value.signerKeyId,
    previousCheckpointDigest: value.previousCheckpointDigest,
    signature: value.signature
  });
}


export interface RegistryCheckpointChainVerification {
  readonly status: "valid" | "empty" | "invalid-signature" | "chain-mismatch" | "registry-mismatch";
  readonly checkpointCount: number;
  readonly verifiedCheckpointCount: number;
  readonly headCheckpointDigest: string | null;
  readonly issues: readonly string[];
}

/**
 * Verify an ordered checkpoint chain. Historical registry digests are authenticated
 * by their signatures but cannot be compared with historical registry contents unless
 * those snapshots are separately supplied. The final checkpoint is compared with the
 * current registry. The caller remains responsible for independently pinning the
 * expected chain head to detect truncation or rollback.
 */
export async function verifyVerificationKeyRegistryCheckpointChain(
  checkpoints: readonly SignedVerificationKeyRegistryCheckpoint[],
  registry: VerificationKeyRegistry,
  publicKey: CryptoKey,
  options: { readonly expectedHeadCheckpointDigest?: string; readonly expectedSignerKeyId?: string } = {}
): Promise<RegistryCheckpointChainVerification> {
  validatePublicKey(publicKey);
  if (!Array.isArray(checkpoints)) throw new TypeError("Checkpoint chain must be an array.");
  if (checkpoints.length === 0) {
    return Object.freeze({
      status: "empty", checkpointCount: 0, verifiedCheckpointCount: 0,
      headCheckpointDigest: null, issues: Object.freeze(["Checkpoint chain is empty."])
    });
  }

  const issues: string[] = [];
  const seen = new Set<string>();
  let previousDigest: string | null = null;
  let previousTime = Number.NEGATIVE_INFINITY;
  let verifiedCheckpointCount = 0;
  let headCheckpointDigest: string | null = null;

  for (let index = 0; index < checkpoints.length; index++) {
    const checkpoint = checkpoints[index]!;
    validateCheckpointShape(checkpoint);
    const digest = await digestText(checkpointDigestPayload(checkpoint));
    if (options.expectedSignerKeyId !== undefined && checkpoint.signerKeyId !== options.expectedSignerKeyId) {
      issues.push(`Checkpoint ${index} has an unexpected signer key ID.`);
      return Object.freeze({
        status: "invalid-signature", checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    const signatureValid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, publicKey,
      base64UrlDecode(checkpoint.signature), new TextEncoder().encode(checkpointPayload(checkpoint))
    );
    if (!signatureValid) {
      issues.push(`Checkpoint ${index} has an invalid signature.`);
      return Object.freeze({
        status: "invalid-signature", checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    if (checkpoint.previousCheckpointDigest !== previousDigest) {
      issues.push(`Checkpoint ${index} does not link to the immediately preceding checkpoint.`);
      return Object.freeze({
        status: "chain-mismatch", checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    const time = Date.parse(checkpoint.createdAt);
    if (time < previousTime) {
      issues.push(`Checkpoint ${index} is earlier than its predecessor.`);
      return Object.freeze({
        status: "chain-mismatch", checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    if (seen.has(digest)) {
      issues.push(`Checkpoint ${index} duplicates an earlier checkpoint.`);
      return Object.freeze({
        status: "chain-mismatch", checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    verifiedCheckpointCount++;
    seen.add(digest);
    previousDigest = digest;
    previousTime = time;
    headCheckpointDigest = digest;
  }

  if (options.expectedHeadCheckpointDigest !== undefined &&
      headCheckpointDigest !== options.expectedHeadCheckpointDigest) {
    issues.push("The verified chain head does not match the independently expected head digest.");
    return Object.freeze({
      status: "chain-mismatch", checkpointCount: checkpoints.length,
      verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
    });
  }

  const currentRegistryDigest = await digestText(await serializeVerificationKeyRegistry(registry));
  const head = checkpoints[checkpoints.length - 1]!;
  if (head.registryDigest !== currentRegistryDigest || head.historyCount !== registry.history().length) {
    issues.push("The final checkpoint does not describe the supplied current registry snapshot.");
    return Object.freeze({
      status: "registry-mismatch", checkpointCount: checkpoints.length,
      verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
    });
  }

  return Object.freeze({
    status: "valid", checkpointCount: checkpoints.length,
    verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze([])
  });
}


export interface RegistryCheckpointAuthorityChainVerification {
  readonly status:
    | "valid" | "empty" | "invalid-signature" | "chain-mismatch" | "registry-mismatch"
    | "unknown-key" | "untrusted-key" | "revoked-key" | "outside-validity"
    | "trust-unknown" | "wrong-purpose";
  readonly checkpointCount: number;
  readonly verifiedCheckpointCount: number;
  readonly headCheckpointDigest: string | null;
  readonly issues: readonly string[];
  readonly failedSignerKeyId?: string;
  readonly trust?: KeyTrustEvaluation;
}

/**
 * Verify a checkpoint chain using a separately supplied authority registry.
 * The authority registry must be selected and maintained by the caller in a
 * distinct trust domain from the subject registry being checkpointed. By default,
 * signer trust is evaluated at the relying party current evaluation time. Optional
 * checkpoint-time evaluation uses the signed createdAt claim; it is not trusted timestamping.
 */
export async function verifyVerificationKeyRegistryCheckpointChainWithRegistry(
  checkpoints: readonly SignedVerificationKeyRegistryCheckpoint[],
  subjectRegistry: VerificationKeyRegistry,
  authorityRegistry: VerificationKeyRegistry,
  policy: VerificationTrustPolicy = {},
  options: {
    readonly expectedHeadCheckpointDigest?: string;
    /** Evaluate each signer at the checkpoint's claimed creation time. */
    readonly evaluateSignerAtCheckpointTime?: boolean;
  } = {}
): Promise<RegistryCheckpointAuthorityChainVerification> {
  if (!Array.isArray(checkpoints)) throw new TypeError("Checkpoint chain must be an array.");
  if (checkpoints.length === 0) {
    return Object.freeze({
      status: "empty", checkpointCount: 0, verifiedCheckpointCount: 0,
      headCheckpointDigest: null, issues: Object.freeze(["Checkpoint chain is empty."])
    });
  }
  const issues: string[] = [];
  const seen = new Set<string>();
  let previousDigest: string | null = null;
  let previousTime = Number.NEGATIVE_INFINITY;
  let verifiedCheckpointCount = 0;
  let headCheckpointDigest: string | null = null;

  for (let index = 0; index < checkpoints.length; index++) {
    const checkpoint = checkpoints[index]!;
    validateCheckpointShape(checkpoint);
    const keyId = checkpoint.signerKeyId;
    const record = authorityRegistry.get(keyId);
    const fail = (
      status: RegistryCheckpointAuthorityChainVerification["status"],
      message: string,
      trust?: KeyTrustEvaluation
    ): RegistryCheckpointAuthorityChainVerification => {
      issues.push(message);
      return Object.freeze({
        status, checkpointCount: checkpoints.length, verifiedCheckpointCount,
        headCheckpointDigest, issues: Object.freeze([...issues]),
        failedSignerKeyId: keyId,
        ...(trust ? { trust } : {})
      });
    };
    if (!record) return fail("unknown-key", `Checkpoint ${index} references unknown authority key '${keyId}'.`);
    const trust = evaluateVerificationKeyTrust(record, options.evaluateSignerAtCheckpointTime
      ? { ...policy, evaluatedAt: checkpoint.createdAt }
      : policy);
    if (!record.purposes.includes("registry-checkpoint-signing")) {
      return fail("wrong-purpose", `Authority key '${keyId}' lacks registry-checkpoint-signing purpose.`, trust);
    }
    if (trust.status === "revoked") return fail("revoked-key", `Authority key '${keyId}' is revoked.`, trust);
    if (trust.status === "not-yet-valid" || trust.status === "expired") {
      return fail("outside-validity", `Authority key '${keyId}' is outside its validity window.`, trust);
    }
    if (trust.status === "untrusted") return fail("untrusted-key", `Authority key '${keyId}' is untrusted.`, trust);
    if (trust.status === "unknown" && policy.requireTrusted !== false) {
      return fail("trust-unknown", `Authority key '${keyId}' has unknown trust.`, trust);
    }
    const digest = await digestText(checkpointDigestPayload(checkpoint));
    const signatureValid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, record.publicKey,
      base64UrlDecode(checkpoint.signature), new TextEncoder().encode(checkpointPayload(checkpoint))
    );
    if (!signatureValid) return fail("invalid-signature", `Checkpoint ${index} has an invalid signature.`, trust);
    if (checkpoint.previousCheckpointDigest !== previousDigest) {
      return fail("chain-mismatch", `Checkpoint ${index} does not link to its immediate predecessor.`, trust);
    }
    const time = Date.parse(checkpoint.createdAt);
    if (time < previousTime) return fail("chain-mismatch", `Checkpoint ${index} is earlier than its predecessor.`, trust);
    if (seen.has(digest)) return fail("chain-mismatch", `Checkpoint ${index} duplicates an earlier checkpoint.`, trust);
    seen.add(digest);
    previousDigest = digest;
    previousTime = time;
    headCheckpointDigest = digest;
    verifiedCheckpointCount++;
  }

  if (options.expectedHeadCheckpointDigest !== undefined &&
      headCheckpointDigest !== options.expectedHeadCheckpointDigest) {
    issues.push("The verified chain head does not match the independently expected head digest.");
    return Object.freeze({
      status: "chain-mismatch", checkpointCount: checkpoints.length,
      verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
    });
  }
  const currentRegistryDigest = await digestText(await serializeVerificationKeyRegistry(subjectRegistry));
  const head = checkpoints[checkpoints.length - 1]!;
  if (head.registryDigest !== currentRegistryDigest || head.historyCount !== subjectRegistry.history().length) {
    issues.push("The final checkpoint does not describe the supplied current subject registry snapshot.");
    return Object.freeze({
      status: "registry-mismatch", checkpointCount: checkpoints.length,
      verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
    });
  }
  return Object.freeze({
    status: "valid", checkpointCount: checkpoints.length,
    verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze([])
  });
}


export interface RegistryCheckpointSnapshotChainVerification {
  readonly status: "valid" | "empty" | "snapshot-count-mismatch" | "invalid-signature" | "chain-mismatch" | "registry-mismatch" | "history-regression" | "history-mismatch";
  readonly checkpointCount: number;
  readonly verifiedCheckpointCount: number;
  readonly headCheckpointDigest: string | null;
  readonly issues: readonly string[];
}

/**
 * Verify a checkpoint chain against the historical registry snapshots it claims
 * to describe. Snapshots must be supplied in checkpoint order. Lifecycle history
 * must be append-only across the supplied snapshots; this is a consistency check,
 * not proof that the snapshots or history were independently retained.
 */
export async function verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots(
  checkpoints: readonly SignedVerificationKeyRegistryCheckpoint[],
  snapshots: readonly VerificationKeyRegistry[],
  publicKey: CryptoKey,
  options: { readonly expectedHeadCheckpointDigest?: string; readonly expectedSignerKeyId?: string } = {}
): Promise<RegistryCheckpointSnapshotChainVerification> {
  if (!Array.isArray(checkpoints) || !Array.isArray(snapshots)) {
    throw new TypeError("Checkpoints and registry snapshots must be arrays.");
  }
  if (checkpoints.length === 0) {
    return Object.freeze({
      status: "empty", checkpointCount: 0, verifiedCheckpointCount: 0,
      headCheckpointDigest: null, issues: Object.freeze(["Checkpoint chain is empty."])
    });
  }
  if (checkpoints.length !== snapshots.length) {
    return Object.freeze({
      status: "snapshot-count-mismatch", checkpointCount: checkpoints.length,
      verifiedCheckpointCount: 0, headCheckpointDigest: null,
      issues: Object.freeze(["A historical registry snapshot is required for every checkpoint."])
    });
  }
  const issues: string[] = [];
  let previousHistory: readonly KeyRegistryEvent[] = [];
  let previousDigest: string | null = null;
  let verifiedCheckpointCount = 0;
  let headCheckpointDigest: string | null = null;

  for (let index = 0; index < checkpoints.length; index++) {
    const checkpoint = checkpoints[index]!;
    const snapshot = snapshots[index]!;
    validateCheckpointShape(checkpoint);
    if (options.expectedSignerKeyId !== undefined && checkpoint.signerKeyId !== options.expectedSignerKeyId) {
      issues.push(`Checkpoint ${index} has an unexpected signer key ID.`);
      return Object.freeze({
        status: "invalid-signature", checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    const verified = await verifyVerificationKeyRegistryCheckpoint(
      checkpoint, snapshot, publicKey, { expectedPreviousCheckpointDigest: previousDigest }
    );
    if (verified.status === "invalid-signature") issues.push(`Checkpoint ${index} has an invalid signature.`);
    else if (verified.status === "chain-mismatch") issues.push(`Checkpoint ${index} breaks predecessor continuity.`);
    else if (verified.status === "registry-mismatch") issues.push(`Checkpoint ${index} does not match its corresponding historical registry snapshot.`);
    if (verified.status !== "valid") {
      return Object.freeze({
        status: verified.status, checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    const history = snapshot.history();
    if (history.length !== checkpoint.historyCount) {
      issues.push(`Checkpoint ${index} history count differs from its snapshot.`);
      return Object.freeze({
        status: "history-mismatch", checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    if (history.length < previousHistory.length ||
        previousHistory.some((event, eventIndex) => {
          const current = history[eventIndex]!;
          return event.type !== current.type ||
            event.keyId !== current.keyId ||
            event.replacementKeyId !== current.replacementKeyId ||
            event.occurredAt !== current.occurredAt ||
            event.reason !== current.reason;
        })) {
      issues.push(`Checkpoint ${index} removes or rewrites an earlier lifecycle event.`);
      return Object.freeze({
        status: "history-regression", checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    const historyCheck = verifyVerificationKeyRegistryHistory(snapshot);
    if (historyCheck.status !== "valid") {
      issues.push(...historyCheck.issues.map(issue => `Checkpoint ${index}: ${issue}`));
      return Object.freeze({
        status: "history-mismatch", checkpointCount: checkpoints.length,
        verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
      });
    }
    previousHistory = history;
    previousDigest = verified.checkpointDigest;
    headCheckpointDigest = verified.checkpointDigest;
    verifiedCheckpointCount++;
  }

  if (options.expectedHeadCheckpointDigest !== undefined &&
      headCheckpointDigest !== options.expectedHeadCheckpointDigest) {
    issues.push("The verified chain head does not match the independently expected head digest.");
    return Object.freeze({
      status: "chain-mismatch", checkpointCount: checkpoints.length,
      verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze(issues)
    });
  }
  return Object.freeze({
    status: "valid", checkpointCount: checkpoints.length,
    verifiedCheckpointCount, headCheckpointDigest, issues: Object.freeze([])
  });
}


export interface VerificationKeyRegistryAuditEntry {
  readonly checkpoint: SignedVerificationKeyRegistryCheckpoint;
  readonly registry: string;
}
export interface VerificationKeyRegistryAuditLog {
  readonly format: "shakeflake-verification-key-registry-audit-log";
  readonly formatVersion: 1;
  readonly entries: readonly VerificationKeyRegistryAuditEntry[];
}
export interface VerificationKeyRegistryAuditLogVerification {
  readonly status: "valid" | "empty" | "invalid-signature" | "chain-mismatch" | "registry-mismatch" | "history-regression" | "history-mismatch" | "snapshot-count-mismatch" | "unknown-key" | "untrusted-key" | "revoked-key" | "outside-validity" | "trust-unknown" | "wrong-purpose" | "authority-registry-invalid";
  readonly entryCount: number;
  readonly verifiedEntryCount: number;
  readonly headCheckpointDigest: string | null;
  readonly issues: readonly string[];
}

function freezeAuditLog(entries: readonly VerificationKeyRegistryAuditEntry[]): VerificationKeyRegistryAuditLog {
  return Object.freeze({
    format: "shakeflake-verification-key-registry-audit-log" as const,
    formatVersion: 1 as const,
    entries: Object.freeze(entries.map(entry => Object.freeze({
      checkpoint: Object.freeze({ ...entry.checkpoint }),
      registry: entry.registry
    })))
  });
}

/** Start a durable audit log with a signed genesis checkpoint. */
export async function createVerificationKeyRegistryAuditLog(
  checkpoint: SignedVerificationKeyRegistryCheckpoint,
  registry: VerificationKeyRegistry,
  signerPublicKey: CryptoKey
): Promise<VerificationKeyRegistryAuditLog> {
  const verified = await verifyVerificationKeyRegistryCheckpoint(checkpoint, registry, signerPublicKey, {
    expectedPreviousCheckpointDigest: null
  });
  if (verified.status !== "valid") throw new Error("Genesis checkpoint does not verify against the supplied registry.");
  return freezeAuditLog([{ checkpoint, registry: await serializeVerificationKeyRegistry(registry) }]);
}

/**
 * Append one signed snapshot. The input log is validated before extension; callers
 * must still persist the returned value atomically and retain an independent head.
 */
export async function appendVerificationKeyRegistryAuditLog(
  log: VerificationKeyRegistryAuditLog,
  checkpoint: SignedVerificationKeyRegistryCheckpoint,
  registry: VerificationKeyRegistry,
  signerPublicKey: CryptoKey
): Promise<VerificationKeyRegistryAuditLog> {
  validateAuditLogShape(log);
  const existing = await Promise.all(log.entries.map(entry => deserializeVerificationKeyRegistry(entry.registry)));
  const existingCheck = await verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots(
    log.entries.map(entry => entry.checkpoint), existing, signerPublicKey
  );
  if (existingCheck.status !== "valid") throw new Error("Cannot append to an invalid registry audit log.");
  const previous = existingCheck.headCheckpointDigest;
  const verified = await verifyVerificationKeyRegistryCheckpoint(checkpoint, registry, signerPublicKey, {
    expectedPreviousCheckpointDigest: previous
  });
  if (verified.status !== "valid") throw new Error("New checkpoint does not extend the audit log or match its registry snapshot.");
  const next = freezeAuditLog([
    ...log.entries,
    { checkpoint, registry: await serializeVerificationKeyRegistry(registry) }
  ]);
  const snapshots = [...existing, registry];
  const chainCheck = await verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots(
    next.entries.map(entry => entry.checkpoint), snapshots, signerPublicKey
  );
  if (chainCheck.status !== "valid") throw new Error("Appended audit log failed full-chain validation.");
  return next;
}

function validateAuditLogShape(value: unknown): asserts value is VerificationKeyRegistryAuditLog {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Malformed verification key registry audit log.");
  }
  const item = value as Record<string, unknown>;
  if (Object.keys(item).sort().join(",") !== "entries,format,formatVersion" ||
      item.format !== "shakeflake-verification-key-registry-audit-log" ||
      item.formatVersion !== 1 || !Array.isArray(item.entries)) {
    throw new TypeError("Malformed or unsupported verification key registry audit log.");
  }
  for (const entry of item.entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
        Object.keys(entry).sort().join(",") !== "checkpoint,registry" ||
        typeof (entry as Record<string, unknown>).registry !== "string") {
      throw new TypeError("Malformed registry audit log entry.");
    }
    validateCheckpointShape((entry as Record<string, unknown>).checkpoint);
  }
}

/** Canonical JSON persistence with a SHA-256 integrity digest over every entry. */
export async function serializeVerificationKeyRegistryAuditLog(
  log: VerificationKeyRegistryAuditLog
): Promise<string> {
  validateAuditLogShape(log);
  const payload = {
    format: log.format,
    formatVersion: log.formatVersion,
    entries: log.entries.map(entry => ({
      checkpoint: JSON.parse(serializeVerificationKeyRegistryCheckpoint(entry.checkpoint)),
      registry: entry.registry
    }))
  };
  const integrity = await digestText(JSON.stringify(payload));
  return JSON.stringify({ ...payload, integrity });
}

/** Restore an immutable log and validate each embedded registry snapshot and envelope digest. */
export async function deserializeVerificationKeyRegistryAuditLog(
  serialized: string
): Promise<VerificationKeyRegistryAuditLog> {
  let value: unknown;
  try { value = JSON.parse(serialized); }
  catch { throw new TypeError("Registry audit log must be valid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Malformed registry audit log envelope.");
  }
  const envelope = value as Record<string, unknown>;
  if (Object.keys(envelope).sort().join(",") !== "entries,format,formatVersion,integrity" ||
      envelope.format !== "shakeflake-verification-key-registry-audit-log" ||
      envelope.formatVersion !== 1 || !Array.isArray(envelope.entries) ||
      typeof envelope.integrity !== "string" || !/^sha256:[0-9a-f]{64}$/.test(envelope.integrity)) {
    throw new TypeError("Malformed or unsupported registry audit log envelope.");
  }
  const payload = {
    format: envelope.format,
    formatVersion: envelope.formatVersion,
    entries: envelope.entries
  };
  if (await digestText(JSON.stringify(payload)) !== envelope.integrity) {
    throw new Error("Registry audit log integrity check failed.");
  }
  const entries: VerificationKeyRegistryAuditEntry[] = [];
  for (const raw of envelope.entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
        Object.keys(raw).sort().join(",") !== "checkpoint,registry" ||
        typeof (raw as Record<string, unknown>).registry !== "string") {
      throw new TypeError("Malformed registry audit log entry.");
    }
    const entry = raw as Record<string, unknown>;
    const checkpoint = deserializeVerificationKeyRegistryCheckpoint(JSON.stringify(entry.checkpoint));
    const registry = String(entry.registry);
    await deserializeVerificationKeyRegistry(registry);
    entries.push({ checkpoint, registry });
  }
  return freezeAuditLog(entries);
}

/** Verify signatures, snapshot contents, lifecycle-history continuity, and optional pinned head. */
export async function verifyVerificationKeyRegistryAuditLog(
  log: VerificationKeyRegistryAuditLog,
  signerPublicKey: CryptoKey,
  options: { readonly expectedHeadCheckpointDigest?: string } = {}
): Promise<VerificationKeyRegistryAuditLogVerification> {
  validateAuditLogShape(log);
  if (log.entries.length === 0) {
    return Object.freeze({
      status: "empty", entryCount: 0, verifiedEntryCount: 0,
      headCheckpointDigest: null, issues: Object.freeze(["Audit log is empty."])
    });
  }
  const snapshots = await Promise.all(log.entries.map(entry => deserializeVerificationKeyRegistry(entry.registry)));
  const result = await verifyVerificationKeyRegistryCheckpointChainAgainstSnapshots(
    log.entries.map(entry => entry.checkpoint), snapshots, signerPublicKey,
    options.expectedHeadCheckpointDigest === undefined ? {} : { expectedHeadCheckpointDigest: options.expectedHeadCheckpointDigest }
  );
  return Object.freeze({
    status: result.status,
    entryCount: result.checkpointCount,
    verifiedEntryCount: result.verifiedCheckpointCount,
    headCheckpointDigest: result.headCheckpointDigest,
    issues: result.issues
  });
}


export interface RegistryAuditAuthorityVerification extends VerificationKeyRegistryAuditLogVerification {
  readonly failedSignerKeyId?: string;
  readonly trust?: KeyTrustEvaluation;
}

/** Verify an audit log whose checkpoints may be signed by different trusted authorities. */
export async function verifyVerificationKeyRegistryAuditLogWithRegistry(
  log: VerificationKeyRegistryAuditLog,
  authorityRegistry: VerificationKeyRegistry,
  policy: VerificationTrustPolicy = {},
  options: {
    readonly expectedHeadCheckpointDigest?: string;
    readonly evaluateSignerAtCheckpointTime?: boolean;
  } = {}
): Promise<RegistryAuditAuthorityVerification> {
  validateAuditLogShape(log);
  if (log.entries.length === 0) {
    return Object.freeze({
      status: "empty", entryCount: 0, verifiedEntryCount: 0,
      headCheckpointDigest: null, issues: Object.freeze(["Audit log is empty."])
    });
  }
  const snapshots = await Promise.all(log.entries.map(entry => deserializeVerificationKeyRegistry(entry.registry)));
  const issues: string[] = [];
  let previousDigest: string | null = null;
  let previousTime = Number.NEGATIVE_INFINITY;
  let previousHistory: readonly KeyRegistryEvent[] = [];
  let headCheckpointDigest: string | null = null;
  let verifiedEntryCount = 0;
  const seenCheckpointDigests = new Set<string>();
  for (let index = 0; index < log.entries.length; index++) {
    const { checkpoint } = log.entries[index]!;
    const snapshot = snapshots[index]!;
    validateCheckpointShape(checkpoint);
    const record = authorityRegistry.get(checkpoint.signerKeyId);
    const fail = (
      status: RegistryAuditAuthorityVerification["status"],
      message: string,
      trust?: KeyTrustEvaluation
    ): RegistryAuditAuthorityVerification => {
      issues.push(message);
      return Object.freeze({
        status, entryCount: log.entries.length, verifiedEntryCount,
        headCheckpointDigest, issues: Object.freeze([...issues]),
        failedSignerKeyId: checkpoint.signerKeyId,
        ...(trust ? { trust } : {})
      });
    };
    if (!record) return fail("unknown-key", `Checkpoint ${index} references unknown authority key '${checkpoint.signerKeyId}'.`);
    const trust = evaluateVerificationKeyTrust(record, options.evaluateSignerAtCheckpointTime
      ? { ...policy, evaluatedAt: checkpoint.createdAt }
      : policy);
    if (!record.purposes.includes("registry-checkpoint-signing")) {
      return fail("wrong-purpose", `Authority key '${checkpoint.signerKeyId}' lacks registry-checkpoint-signing purpose.`, trust);
    }
    if (trust.status === "revoked") return fail("revoked-key", `Authority key '${checkpoint.signerKeyId}' is revoked.`, trust);
    if (trust.status === "not-yet-valid" || trust.status === "expired") {
      return fail("outside-validity", `Authority key '${checkpoint.signerKeyId}' is outside its validity window.`, trust);
    }
    if (trust.status === "untrusted") return fail("untrusted-key", `Authority key '${checkpoint.signerKeyId}' is untrusted.`, trust);
    if (trust.status === "unknown" && policy.requireTrusted !== false) {
      return fail("trust-unknown", `Authority key '${checkpoint.signerKeyId}' has unknown trust.`, trust);
    }
    const signatureValid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, record.publicKey,
      base64UrlDecode(checkpoint.signature), new TextEncoder().encode(checkpointPayload(checkpoint))
    );
    if (!signatureValid) return fail("invalid-signature", `Checkpoint ${index} has an invalid signature.`, trust);
    const digest = await digestText(checkpointDigestPayload(checkpoint));
    if (seenCheckpointDigests.has(digest)) {
      return fail("chain-mismatch", `Checkpoint ${index} duplicates an earlier checkpoint.`, trust);
    }
    seenCheckpointDigests.add(digest);
    if (checkpoint.previousCheckpointDigest !== previousDigest ||
        Date.parse(checkpoint.createdAt) < previousTime) {
      return fail("chain-mismatch", `Checkpoint ${index} breaks chain continuity or chronology.`, trust);
    }
    const snapshotDigest = await digestText(await serializeVerificationKeyRegistry(snapshot));
    if (checkpoint.registryDigest !== snapshotDigest ||
        checkpoint.historyCount !== snapshot.history().length) {
      return fail("registry-mismatch", `Checkpoint ${index} does not describe its stored registry snapshot.`, trust);
    }
    const history = snapshot.history();
    if (history.length < previousHistory.length ||
        previousHistory.some((event, eventIndex) => {
          const current = history[eventIndex]!;
          return event.type !== current.type || event.keyId !== current.keyId ||
            event.replacementKeyId !== current.replacementKeyId ||
            event.occurredAt !== current.occurredAt || event.reason !== current.reason;
        })) {
      return fail("history-regression", `Checkpoint ${index} rewrites or removes prior lifecycle history.`, trust);
    }
    const historyCheck = verifyVerificationKeyRegistryHistory(snapshot);
    if (historyCheck.status !== "valid") {
      issues.push(...historyCheck.issues.map(issue => `Checkpoint ${index}: ${issue}`));
      return Object.freeze({
        status: "history-mismatch", entryCount: log.entries.length, verifiedEntryCount,
        headCheckpointDigest, issues: Object.freeze([...issues]),
        failedSignerKeyId: checkpoint.signerKeyId, trust
      });
    }
    previousHistory = history;
    previousDigest = digest;
    previousTime = Date.parse(checkpoint.createdAt);
    headCheckpointDigest = digest;
    verifiedEntryCount++;
  }
  if (options.expectedHeadCheckpointDigest !== undefined &&
      headCheckpointDigest !== options.expectedHeadCheckpointDigest) {
    issues.push("The verified audit-log head differs from the independently pinned digest.");
    return Object.freeze({
      status: "chain-mismatch", entryCount: log.entries.length, verifiedEntryCount,
      headCheckpointDigest, issues: Object.freeze(issues)
    });
  }
  return Object.freeze({
    status: "valid", entryCount: log.entries.length, verifiedEntryCount,
    headCheckpointDigest, issues: Object.freeze([])
  });
}

/**
 * A compare-and-swap append guard for multi-authority audit logs.
 *
 * The expected head and entry count must come from an independently observed
 * storage version. This detects stale writers at the API boundary; the caller
 * must still atomically compare-and-swap the persisted value in its database.
 */
export class RegistryAuditHeadConflictError extends Error {
  readonly code = "REGISTRY_AUDIT_HEAD_CONFLICT";
  constructor(message = "The registry audit log head changed since it was read.") {
    super(message);
    this.name = "RegistryAuditHeadConflictError";
  }
}

function auditLogVerificationOptions(
  expectedHeadCheckpointDigest?: string,
  evaluateSignerAtCheckpointTime?: boolean
): {
  readonly expectedHeadCheckpointDigest?: string;
  readonly evaluateSignerAtCheckpointTime?: boolean;
} {
  return {
    ...(expectedHeadCheckpointDigest === undefined ? {} : { expectedHeadCheckpointDigest }),
    ...(evaluateSignerAtCheckpointTime === undefined ? {} : { evaluateSignerAtCheckpointTime })
  };
}

export async function appendVerificationKeyRegistryAuditLogWithRegistryCAS(
  log: VerificationKeyRegistryAuditLog,
  expectedHeadCheckpointDigest: string,
  expectedEntryCount: number,
  checkpoint: SignedVerificationKeyRegistryCheckpoint,
  registry: VerificationKeyRegistry,
  authorityRegistry: VerificationKeyRegistry,
  policy: VerificationTrustPolicy = {},
  options: { readonly evaluateSignerAtCheckpointTime?: boolean } = {}
): Promise<VerificationKeyRegistryAuditLog> {
  if (!/^sha256:[0-9a-f]{64}$/.test(expectedHeadCheckpointDigest)) {
    throw new TypeError("An independently observed SHA-256 head digest is required.");
  }
  if (!Number.isSafeInteger(expectedEntryCount) || expectedEntryCount < 1) {
    throw new RangeError("Expected entry count must be a positive safe integer.");
  }
  validateAuditLogShape(log);
  if (log.entries.length !== expectedEntryCount) {
    throw new RegistryAuditHeadConflictError("The audit log entry count changed since it was read.");
  }
  const current = await verifyVerificationKeyRegistryAuditLogWithRegistry(
    log, authorityRegistry, policy,
    auditLogVerificationOptions(expectedHeadCheckpointDigest, options.evaluateSignerAtCheckpointTime)
  );
  if (current.status !== "valid" || current.headCheckpointDigest !== expectedHeadCheckpointDigest) {
    throw new RegistryAuditHeadConflictError("The audit log no longer matches the expected head.");
  }
  if (checkpoint.previousCheckpointDigest !== expectedHeadCheckpointDigest) {
    throw new RegistryAuditHeadConflictError("The new checkpoint does not extend the expected head.");
  }
  return appendVerificationKeyRegistryAuditLogWithRegistry(
    log, checkpoint, registry, authorityRegistry, policy,
    auditLogVerificationOptions(expectedHeadCheckpointDigest, options.evaluateSignerAtCheckpointTime)
  );
}


export interface RegistryAuditHeadReceipt {
  readonly format: "shakeflake-registry-audit-head";
  readonly formatVersion: 1;
  readonly logId: string;
  readonly entryCount: number;
  readonly headCheckpointDigest: string;
  readonly previousReceiptDigest: string | null;
  readonly createdAt: string;
  readonly signerKeyId: string;
  readonly signature: string;
}
export interface RegistryAuditHeadReceiptVerification {
  readonly status: "valid" | "empty" | "invalid-signature" | "chain-mismatch" |
    "head-mismatch" | "unknown-key" | "untrusted-key" | "revoked-key" |
    "outside-validity" | "trust-unknown" | "wrong-purpose";
  readonly receiptCount: number;
  readonly verifiedReceiptCount: number;
  readonly headReceiptDigest: string | null;
  readonly issues: readonly string[];
}
function auditHeadReceiptPayload(receipt: Omit<RegistryAuditHeadReceipt, "signature"> | RegistryAuditHeadReceipt): string {
  return JSON.stringify({
    format: receipt.format, formatVersion: receipt.formatVersion,
    logId: receipt.logId, entryCount: receipt.entryCount,
    headCheckpointDigest: receipt.headCheckpointDigest,
    previousReceiptDigest: receipt.previousReceiptDigest,
    createdAt: receipt.createdAt, signerKeyId: receipt.signerKeyId
  });
}
async function auditHeadReceiptDigest(receipt: RegistryAuditHeadReceipt): Promise<string> {
  return digestText(auditHeadReceiptPayload(receipt) + "." + receipt.signature);
}
function validateAuditHeadReceipt(receipt: unknown): asserts receipt is RegistryAuditHeadReceipt {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) throw new TypeError("Malformed audit head receipt.");
  const value = receipt as Record<string, unknown>;
  if (Object.keys(value).sort().join(",") !==
      "createdAt,entryCount,format,formatVersion,headCheckpointDigest,logId,previousReceiptDigest,signature,signerKeyId" ||
      value.format !== "shakeflake-registry-audit-head" || value.formatVersion !== 1 ||
      typeof value.logId !== "string" || !value.logId.trim() ||
      !Number.isSafeInteger(value.entryCount) || (value.entryCount as number) < 1 ||
      typeof value.headCheckpointDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.headCheckpointDigest) ||
      !(value.previousReceiptDigest === null || (typeof value.previousReceiptDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(value.previousReceiptDigest))) ||
      typeof value.createdAt !== "string" || typeof value.signerKeyId !== "string" || !value.signerKeyId.trim() ||
      typeof value.signature !== "string" || !/^[A-Za-z0-9_-]+$/.test(value.signature)) {
    throw new TypeError("Malformed audit head receipt fields.");
  }
  timestamp(value.createdAt, "receipt.createdAt");
}
export async function createRegistryAuditHeadReceipt(
  log: VerificationKeyRegistryAuditLog,
  authorityRegistry: VerificationKeyRegistry,
  signerKeyId: string,
  privateKey: CryptoKey,
  options: {
    readonly logId: string;
    readonly createdAt: string;
    readonly previousReceiptDigest?: string | null;
    readonly policy?: VerificationTrustPolicy;
    readonly evaluateSignerAtCheckpointTime?: boolean;
  }
): Promise<RegistryAuditHeadReceipt> {
  if (!options.logId.trim()) throw new TypeError("Audit log ID must be non-empty.");
  const verified = await verifyVerificationKeyRegistryAuditLogWithRegistry(
    log, authorityRegistry, options.policy ?? {},
    auditLogVerificationOptions(undefined, options.evaluateSignerAtCheckpointTime)
  );
  if (verified.status !== "valid" || !verified.headCheckpointDigest) {
    throw new Error("Cannot anchor an invalid or empty audit log.");
  }
  const record = authorityRegistry.get(signerKeyId);
  if (!record) throw new Error(`Unknown audit-head signer key '${signerKeyId}'.`);
  if (!record.purposes.includes("registry-checkpoint-signing")) throw new Error("Audit-head signer lacks registry-checkpoint-signing purpose.");
  const trust = evaluateVerificationKeyTrust(record, options.policy ?? {});
  if (trust.status !== "trusted") throw new Error(`Audit-head signer is not trusted: ${trust.status}.`);
  if (privateKey.type !== "private" || privateKey.algorithm.name !== "ECDSA" ||
      (privateKey.algorithm as EcKeyAlgorithm).namedCurve !== "P-256" || !privateKey.usages.includes("sign")) {
    throw new TypeError("Audit-head signing requires an ECDSA P-256 private key with sign usage.");
  }
  const payload = {
    format: "shakeflake-registry-audit-head" as const,
    formatVersion: 1 as const,
    logId: options.logId,
    entryCount: verified.entryCount,
    headCheckpointDigest: verified.headCheckpointDigest,
    previousReceiptDigest: options.previousReceiptDigest ?? null,
    createdAt: timestamp(options.createdAt, "createdAt"),
    signerKeyId
  };
  if (payload.previousReceiptDigest !== null && !/^sha256:[0-9a-f]{64}$/.test(payload.previousReceiptDigest)) {
    throw new TypeError("previousReceiptDigest must be a SHA-256 digest.");
  }
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, privateKey,
    new TextEncoder().encode(auditHeadReceiptPayload(payload))
  );
  const receipt = Object.freeze({ ...payload, signature: base64UrlEncode(new Uint8Array(signature)) });
  validateAuditHeadReceipt(receipt);
  return receipt;
}
export async function verifyRegistryAuditHeadReceiptChain(
  receipts: readonly RegistryAuditHeadReceipt[],
  authorityRegistry: VerificationKeyRegistry,
  policy: VerificationTrustPolicy = {},
  options: {
    readonly expectedHeadReceiptDigest?: string;
    readonly expectedLogId?: string;
  } = {}
): Promise<RegistryAuditHeadReceiptVerification> {
  const issues: string[] = [];
  if (receipts.length === 0) return Object.freeze({
    status: "empty", receiptCount: 0, verifiedReceiptCount: 0,
    headReceiptDigest: null, issues: Object.freeze(["No audit-head receipts supplied."])
  });
  let previousDigest: string | null = null;
  let previousEntryCount = 0;
  let previousHeadCheckpointDigest: string | null = null;
  let previousCreatedAt = Number.NEGATIVE_INFINITY;
  let logId: string | null = options.expectedLogId ?? null;
  let headReceiptDigest: string | null = null;
  const seen = new Set<string>();
  for (let index = 0; index < receipts.length; index++) {
    const receipt = receipts[index]!;
    validateAuditHeadReceipt(receipt);
    const fail = (status: RegistryAuditHeadReceiptVerification["status"], message: string) => {
      issues.push(message);
      return Object.freeze({
        status, receiptCount: receipts.length, verifiedReceiptCount: index,
        headReceiptDigest, issues: Object.freeze([...issues])
      });
    };
    if (logId === null) logId = receipt.logId;
    if (receipt.logId !== logId || receipt.previousReceiptDigest !== previousDigest ||
        (index === 0 ? receipt.entryCount < 1 : receipt.entryCount !== previousEntryCount + 1) ||
        (index > 0 && receipt.headCheckpointDigest === previousHeadCheckpointDigest) ||
        Date.parse(receipt.createdAt) < previousCreatedAt) {
      return fail("chain-mismatch", `Audit-head receipt ${index} breaks log identity, sequence, predecessor, or chronology.`);
    }
    const record = authorityRegistry.get(receipt.signerKeyId);
    if (!record) return fail("unknown-key", `Unknown audit-head signer '${receipt.signerKeyId}'.`);
    if (!record.purposes.includes("registry-checkpoint-signing")) return fail("wrong-purpose", "Audit-head signer has the wrong purpose.");
    const trust = evaluateVerificationKeyTrust(record, policy);
    if (trust.status === "revoked") return fail("revoked-key", "Audit-head signer is revoked.");
    if (trust.status === "not-yet-valid" || trust.status === "expired") return fail("outside-validity", "Audit-head signer is outside its validity window.");
    if (trust.status === "untrusted") return fail("untrusted-key", "Audit-head signer is untrusted.");
    if (trust.status !== "trusted" && policy.requireTrusted !== false) return fail("trust-unknown", "Audit-head signer trust is unknown.");
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, record.publicKey,
      base64UrlDecode(receipt.signature), new TextEncoder().encode(auditHeadReceiptPayload(receipt))
    );
    if (!valid) return fail("invalid-signature", `Audit-head receipt ${index} signature is invalid.`);
    const digest = await auditHeadReceiptDigest(receipt);
    if (seen.has(digest)) return fail("chain-mismatch", "Duplicate audit-head receipt detected.");
    seen.add(digest);
    previousDigest = digest;
    previousEntryCount = receipt.entryCount;
    previousHeadCheckpointDigest = receipt.headCheckpointDigest;
    previousCreatedAt = Date.parse(receipt.createdAt);
    headReceiptDigest = digest;
  }
  if (options.expectedHeadReceiptDigest !== undefined && headReceiptDigest !== options.expectedHeadReceiptDigest) {
    return Object.freeze({
      status: "head-mismatch", receiptCount: receipts.length, verifiedReceiptCount: receipts.length,
      headReceiptDigest, issues: Object.freeze(["Receipt chain does not match the independently pinned head digest."])
    });
  }
  return Object.freeze({
    status: "valid", receiptCount: receipts.length, verifiedReceiptCount: receipts.length,
    headReceiptDigest, issues: Object.freeze([])
  });
}
export async function verifyRegistryAuditHeadReceiptsAgainstLog(
  receipts: readonly RegistryAuditHeadReceipt[],
  log: VerificationKeyRegistryAuditLog,
  authorityRegistry: VerificationKeyRegistry,
  policy: VerificationTrustPolicy = {},
  options: {
    readonly expectedHeadReceiptDigest?: string;
    readonly expectedLogId?: string;
    readonly evaluateSignerAtCheckpointTime?: boolean;
  } = {}
): Promise<RegistryAuditHeadReceiptVerification> {
  const chain = await verifyRegistryAuditHeadReceiptChain(receipts, authorityRegistry, policy, options);
  if (chain.status !== "valid") return chain;
  const receipt = receipts[receipts.length - 1]!;
  const logCheck = await verifyVerificationKeyRegistryAuditLogWithRegistry(
    log, authorityRegistry, policy,
    auditLogVerificationOptions(undefined, options.evaluateSignerAtCheckpointTime)
  );
  if (logCheck.status !== "valid" || logCheck.entryCount !== receipt.entryCount ||
      logCheck.headCheckpointDigest !== receipt.headCheckpointDigest) {
    return Object.freeze({
      status: "head-mismatch", receiptCount: chain.receiptCount,
      verifiedReceiptCount: chain.verifiedReceiptCount, headReceiptDigest: chain.headReceiptDigest,
      issues: Object.freeze(["Latest signed head receipt does not describe the supplied audit log."])
    });
  }
  return chain;
}
export function serializeRegistryAuditHeadReceipt(receipt: RegistryAuditHeadReceipt): string {
  validateAuditHeadReceipt(receipt);
  return JSON.stringify({
    format: receipt.format, formatVersion: receipt.formatVersion, logId: receipt.logId,
    entryCount: receipt.entryCount, headCheckpointDigest: receipt.headCheckpointDigest,
    previousReceiptDigest: receipt.previousReceiptDigest, createdAt: receipt.createdAt,
    signerKeyId: receipt.signerKeyId, signature: receipt.signature
  });
}
export function deserializeRegistryAuditHeadReceipt(serialized: string): RegistryAuditHeadReceipt {
  let value: unknown;
  try { value = JSON.parse(serialized); } catch { throw new TypeError("Audit-head receipt must be valid JSON."); }
  validateAuditHeadReceipt(value);
  return Object.freeze({ ...value });
}

/** Create a multi-authority audit log from a genesis checkpoint. */
export async function createVerificationKeyRegistryAuditLogWithRegistry(
  checkpoint: SignedVerificationKeyRegistryCheckpoint,
  registry: VerificationKeyRegistry,
  authorityRegistry: VerificationKeyRegistry,
  policy: VerificationTrustPolicy = {},
  options: { readonly evaluateSignerAtCheckpointTime?: boolean } = {}
): Promise<VerificationKeyRegistryAuditLog> {
  const log = freezeAuditLog([{ checkpoint, registry: await serializeVerificationKeyRegistry(registry) }]);
  const result = await verifyVerificationKeyRegistryAuditLogWithRegistry(log, authorityRegistry, policy, options);
  if (result.status !== "valid") throw new Error("Genesis checkpoint does not verify against the authority registry and subject snapshot.");
  return log;
}

/** Append a checkpoint signed by any eligible key in the authority registry. */
export async function appendVerificationKeyRegistryAuditLogWithRegistry(
  log: VerificationKeyRegistryAuditLog,
  checkpoint: SignedVerificationKeyRegistryCheckpoint,
  registry: VerificationKeyRegistry,
  authorityRegistry: VerificationKeyRegistry,
  policy: VerificationTrustPolicy = {},
  options: {
    readonly expectedHeadCheckpointDigest?: string;
    readonly evaluateSignerAtCheckpointTime?: boolean;
  } = {}
): Promise<VerificationKeyRegistryAuditLog> {
  const current = await verifyVerificationKeyRegistryAuditLogWithRegistry(
    log, authorityRegistry, policy,
    auditLogVerificationOptions(options.expectedHeadCheckpointDigest, options.evaluateSignerAtCheckpointTime)
  );
  if (current.status !== "valid" || !current.headCheckpointDigest) {
    throw new Error("Cannot append to an invalid or unpinned registry audit log.");
  }
  const next = freezeAuditLog([
    ...log.entries,
    { checkpoint, registry: await serializeVerificationKeyRegistry(registry) }
  ]);
  const verified = await verifyVerificationKeyRegistryAuditLogWithRegistry(
    next, authorityRegistry, policy,
    auditLogVerificationOptions(undefined, options.evaluateSignerAtCheckpointTime)
  );
  if (verified.status !== "valid") throw new Error("New checkpoint does not validly extend the multi-authority audit log.");
  return next;
}
