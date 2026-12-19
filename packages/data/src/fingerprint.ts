/**
 * Deterministic JSON canonicalization and SHA-256 for dataset content.
 * Object keys are sorted recursively; array order is significant.
 */
function canonicalize(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Fingerprint input contains a non-finite number.");
    return value;
  }
  if (typeof value !== "object") throw new TypeError("Fingerprint input must contain only JSON values.");
  if (ancestors.has(value)) throw new TypeError("Fingerprint input must not contain cycles.");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => canonicalize(item, ancestors));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Fingerprint input must contain only plain objects and arrays.");
    }
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined) throw new TypeError(`Fingerprint input contains undefined at key "${key}".`);
      result[key] = canonicalize(item, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalizeDatasetContent(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export async function fingerprintDatasetContent(value: unknown): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto SHA-256 is unavailable in this runtime.");
  const bytes = new TextEncoder().encode(canonicalizeDatasetContent(value));
  const digest = await subtle.digest("SHA-256", bytes);
  return `sha256:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}
