import { randomUUID } from "node:crypto";
import { mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { backupSqliteDatabase, verifySqliteBackup, type SqliteBackupResult } from "./sqlite-backup.js";
import type { DatabaseSync } from "node:sqlite";

export interface SqliteBackupGenerationOptions {
  readonly prefix?: string;
  /** Keep this many newest verified generations. Omit to disable pruning. */
  readonly retain?: number;
}

export interface SqliteBackupGenerationResult extends SqliteBackupResult {
  readonly generationId: string;
  readonly removedGenerations: readonly string[];
}

const SAFE_PREFIX = /^[A-Za-z0-9_-]{1,64}$/;
const GENERATION_SUFFIX = /^(.+)-(\d{8}T\d{9}Z)-([a-f0-9-]{36})\.sqlite$/;

/**
 * Create and verify a uniquely named backup generation before applying optional
 * retention. Invalid or incomplete older generations are never selected for
 * deletion. Retention is opt-in; no files are pruned when retain is omitted.
 * Callers must serialize concurrent rotations targeting the same directory.
 */
export async function createSqliteBackupGeneration(
  source: DatabaseSync,
  directoryPath: string,
  options: SqliteBackupGenerationOptions = {}
): Promise<SqliteBackupGenerationResult> {
  if (typeof directoryPath !== "string" || !directoryPath.trim()) {
    throw new TypeError("directoryPath must be a non-empty path.");
  }
  const prefix = options.prefix ?? "shakeflake";
  if (!SAFE_PREFIX.test(prefix)) throw new TypeError("prefix must contain 1-64 filesystem-safe characters.");
  const retain = options.retain;
  if (retain !== undefined && (!Number.isSafeInteger(retain) || retain < 1 || retain > 10000)) {
    throw new RangeError("retain must be an integer between 1 and 10000.");
  }

  await mkdir(directoryPath, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.(\d{3})/, "$1");
  const generationId = prefix + "-" + timestamp + "-" + randomUUID();
  const destinationPath = join(directoryPath, generationId + ".sqlite");
  const manifestPath = destinationPath + ".manifest.json";

  let backupResult: SqliteBackupResult;
  try {
    backupResult = await backupSqliteDatabase(source, destinationPath, manifestPath);
    await verifySqliteBackup(destinationPath, manifestPath);
  } catch (error) {
    // A failed creation must not leave a candidate that looks like a generation.
    // Existing verified generations are untouched because pruning starts later.
    try { await unlink(manifestPath); } catch { /* best-effort cleanup */ }
    try { await unlink(destinationPath); } catch { /* best-effort cleanup */ }
    throw error;
  }

  const removedGenerations: string[] = [];
  if (retain !== undefined) {
    const names = await readdir(directoryPath);
    const candidates = names.flatMap(name => {
      const match = GENERATION_SUFFIX.exec(name);
      return match?.[1] === prefix ? [name] : [];
    }).sort((a, b) => b.localeCompare(a));

    const verified: Array<{ name: string; path: string }> = [];
    for (const name of candidates) {
      const path = join(directoryPath, name);
      try {
        await verifySqliteBackup(path, path + ".manifest.json");
        verified.push({ name, path });
      } catch {
        // Preserve corrupt, incomplete, or unmanifested generations for inspection.
      }
    }

    const obsolete = verified.slice(retain);
    const failures: unknown[] = [];
    for (const generation of obsolete) {
      try {
        await unlink(generation.path + ".manifest.json");
        await unlink(generation.path);
        removedGenerations.push(generation.name);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, "One or more obsolete SQLite backup generations could not be removed.");
    }
  }

  return Object.freeze({
    ...backupResult,
    generationId,
    removedGenerations: Object.freeze(removedGenerations)
  });
}
