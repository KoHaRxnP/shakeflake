import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, copyFile, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { backup, DatabaseSync } from "node:sqlite";
import { basename, dirname, resolve, join } from "node:path";
import { randomUUID } from "node:crypto";

export interface SqliteBackupManifest {
  readonly format: "shakeflake-sqlite-backup";
  readonly formatVersion: 1;
  readonly createdAt: string;
  readonly pagesCopied: number;
  readonly sha256: string;
}

export interface SqliteBackupResult {
  readonly destinationPath: string;
  readonly manifestPath: string;
  readonly pagesCopied: number;
  readonly sha256: string;
  readonly integrity: "ok";
}

function assertPath(value: string, name: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(name + " must be a non-empty path.");
  }
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Uint8Array);
  }
  return hash.digest("hex");
}

function isManifest(value: unknown): value is SqliteBackupManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).sort().join(",") === "createdAt,format,formatVersion,pagesCopied,sha256"
    && record.format === "shakeflake-sqlite-backup"
    && record.formatVersion === 1
    && typeof record.createdAt === "string"
    && Number.isFinite(Date.parse(record.createdAt))
    && Number.isSafeInteger(record.pagesCopied)
    && (record.pagesCopied as number) >= 0
    && typeof record.sha256 === "string"
    && /^[a-f0-9]{64}$/.test(record.sha256);
}

async function assertSqliteIntegrity(path: string): Promise<void> {
  const verification = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = verification.prepare("PRAGMA quick_check(1)").all() as Array<{
      readonly quick_check?: unknown;
    }>;
    if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
      throw new Error("SQLite backup failed its integrity check.");
    }
  } finally {
    verification.close();
  }
}

/**
 * Create a consistent SQLite online backup, verify SQLite integrity, and write
 * a SHA-256 sidecar manifest. The manifest detects later byte-level changes;
 * it is not signed and must be stored in a separately trusted location if an
 * attacker may modify both files.
 */
export async function backupSqliteDatabase(
  source: DatabaseSync,
  destinationPath: string,
  manifestPath = destinationPath + ".manifest.json"
): Promise<SqliteBackupResult> {
  assertPath(destinationPath, "destinationPath");
  assertPath(manifestPath, "manifestPath");
  if (destinationPath === manifestPath) {
    throw new TypeError("manifestPath must differ from destinationPath.");
  }

  const pagesCopied = await backup(source, destinationPath);
  if (!Number.isSafeInteger(pagesCopied) || pagesCopied < 0) {
    throw new Error("SQLite backup returned an invalid page count.");
  }
  await assertSqliteIntegrity(destinationPath);
  const sha256 = await hashFile(destinationPath);
  const manifest: SqliteBackupManifest = Object.freeze({
    format: "shakeflake-sqlite-backup",
    formatVersion: 1,
    createdAt: new Date().toISOString(),
    pagesCopied,
    sha256
  });

  const temporaryPath = manifestPath + ".tmp-" + process.pid + "-" + Date.now();
  try {
    await writeFile(temporaryPath, JSON.stringify(manifest) + "\n", { flag: "wx" });
    await rename(temporaryPath, manifestPath);
  } catch (error) {
    try { await unlink(temporaryPath); } catch { /* best-effort temporary-file cleanup */ }
    throw error;
  }

  return Object.freeze({
    destinationPath,
    manifestPath,
    pagesCopied,
    sha256,
    integrity: "ok"
  });
}

/**
 * Verify a backup against its sidecar manifest, then run SQLite quick_check.
 * The manifest digest is only as trustworthy as the location from which it is
 * obtained; use a detached signature or independent anchor for hostile storage.
 */
export async function verifySqliteBackup(
  destinationPath: string,
  manifestPath = destinationPath + ".manifest.json"
): Promise<SqliteBackupManifest> {
  assertPath(destinationPath, "destinationPath");
  assertPath(manifestPath, "manifestPath");
  const raw = await readFile(manifestPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("SQLite backup manifest is not valid JSON.");
  }
  if (!isManifest(parsed)) {
    throw new Error("SQLite backup manifest has an invalid format.");
  }
  const actualDigest = await hashFile(destinationPath);
  if (actualDigest !== parsed.sha256) {
    throw new Error("SQLite backup SHA-256 digest does not match its manifest.");
  }
  await assertSqliteIntegrity(destinationPath);
  return Object.freeze({ ...parsed });
}


export interface SqliteBackupRestoreResult {
  readonly restoredPath: string;
  /** Previous database retained here for an operator-controlled rollback. */
  readonly rollbackPath: string | null;
  readonly manifest: SqliteBackupManifest;
  readonly integrity: "ok";
}

/**
 * Restore a verified backup using same-directory staging and atomic renames.
 *
 * The target database must be closed by every process and must have no -wal or
 * -shm sidecars. Callers must serialize restore operations for this target.
 * The previous database is retained at rollbackPath after success.
 */
export async function restoreSqliteBackup(
  backupPath: string,
  targetPath: string,
  manifestPath = backupPath + ".manifest.json"
): Promise<SqliteBackupRestoreResult> {
  assertPath(backupPath, "backupPath");
  assertPath(targetPath, "targetPath");
  assertPath(manifestPath, "manifestPath");
  const source = resolve(backupPath);
  const target = resolve(targetPath);
  if (source === target || resolve(manifestPath) === target) {
    throw new TypeError("The backup, manifest, and restore target must be distinct paths.");
  }

  // Verify the source before creating or moving any target-side files.
  const manifest = await verifySqliteBackup(source, manifestPath);
  const targetDirectory = dirname(target);
  const token = randomUUID();
  const stagedPath = join(targetDirectory, "." + basename(target) + ".restore-" + token + ".tmp");
  const rollbackPath = target + ".rollback-" + token + ".sqlite";
  let previousMoved = false;
  let stagedInstalled = false;

  try {
    // A live WAL/SHM pair can contain state not represented by the main file.
    for (const sidecar of [target + "-wal", target + "-shm"]) {
      try {
        await access(sidecar);
        throw new Error("Restore target has SQLite sidecar files; close all connections and resolve them before restoring.");
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Restore target")) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }

    await copyFile(source, stagedPath);
    await verifySqliteBackup(stagedPath, manifestPath);

    try {
      await rename(target, rollbackPath);
      previousMoved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    try {
      await rename(stagedPath, target);
      stagedInstalled = true;
      await assertSqliteIntegrity(target);
    } catch (restoreError) {
      if (stagedInstalled) {
        try { await unlink(target); } catch { /* best-effort removal of failed candidate */ }
      }
      if (previousMoved) {
        await rename(rollbackPath, target);
        previousMoved = false;
      }
      throw restoreError;
    }

    return Object.freeze({
      restoredPath: target,
      rollbackPath: previousMoved ? rollbackPath : null,
      manifest,
      integrity: "ok"
    });
  } finally {
    try { await unlink(stagedPath); } catch { /* staged file may already have been renamed */ }
  }
}
