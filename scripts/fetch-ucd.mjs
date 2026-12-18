#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

const version = argument("--version");
const expectedSha256 = argument("--sha256")?.toLowerCase();
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("Usage: node scripts/fetch-ucd.mjs --version <major.minor.patch> [--sha256 <64-hex-digest>]");
  process.exit(2);
}
if (expectedSha256 && !/^[a-f0-9]{64}$/.test(expectedSha256)) {
  console.error("--sha256 must be a 64-character hexadecimal SHA-256 digest.");
  process.exit(2);
}

const sourceUrl = `https://www.unicode.org/Public/${version}/ucd/UnicodeData.txt`;
const response = await fetch(sourceUrl, { redirect: "error" });
if (!response.ok) {
  throw new Error(`Unicode.org returned HTTP ${response.status} for ${sourceUrl}`);
}
const bytes = new Uint8Array(await response.arrayBuffer());
if (bytes.byteLength === 0) throw new Error("Downloaded UnicodeData.txt is empty.");

const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const lines = content.split(/\r?\n/).filter((line) => line.length > 0);
let previousCodePoint = -1;
let pendingRange = null;
for (let index = 0; index < lines.length; index += 1) {
  const fields = lines[index].split(";");
  if (fields.length !== 15 || !/^[0-9A-F]{4,6}$/i.test(fields[0])) {
    throw new Error(`Malformed UnicodeData record at line ${index + 1}.`);
  }
  const codePoint = Number.parseInt(fields[0], 16);
  if (codePoint <= previousCodePoint || codePoint > 0x10ffff) {
    throw new Error(`Non-increasing or out-of-range code point at line ${index + 1}.`);
  }
  previousCodePoint = codePoint;

  const first = /^<(.+), First>$/.exec(fields[1]);
  const last = /^<(.+), Last>$/.exec(fields[1]);
  if (first) {
    if (pendingRange) throw new Error(`Nested range at line ${index + 1}.`);
    pendingRange = { name: first[1], codePoint };
  } else if (last) {
    if (!pendingRange || pendingRange.name !== last[1] || codePoint < pendingRange.codePoint) {
      throw new Error(`Unmatched range terminator at line ${index + 1}.`);
    }
    pendingRange = null;
  } else if (pendingRange) {
    throw new Error(`Unclosed range before line ${index + 1}.`);
  }
}
if (pendingRange) throw new Error("UnicodeData.txt ends with an unclosed First range.");

const sha256 = createHash("sha256").update(bytes).digest("hex");
if (expectedSha256 && sha256 !== expectedSha256) {
  throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, received ${sha256}`);
}

const directory = resolve("data/unicode", version);
const dataPath = resolve(directory, "UnicodeData.txt");
const manifestPath = resolve(directory, "manifest.json");
await mkdir(dirname(dataPath), { recursive: true });
await writeFile(dataPath, bytes);
await writeFile(manifestPath, JSON.stringify({
  dataset: "UnicodeData.txt",
  unicodeVersion: version,
  sourceUrl,
  retrievedAt: new Date().toISOString(),
  sha256,
  byteLength: bytes.byteLength,
  recordCount: lines.length,
  integrity: expectedSha256 ? "matched-user-supplied-sha256" : "https-transport-and-structural-validation-only"
}, null, 2) + "\n");
console.log(`Stored ${lines.length} UnicodeData records for Unicode ${version}.`);
console.log(`SHA-256: ${sha256}`);
console.log(expectedSha256 ? "Expected digest matched." : "No expected digest supplied; verify the digest independently before committing this snapshot.");
