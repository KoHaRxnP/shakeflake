import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { copyFile, lstat, link, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { backup, DatabaseSync } from "node:sqlite";
import { basename, dirname, resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import { withSqliteFilesystemLock } from "./filesystem-lock.js";

export interface SqliteBackupManifest {
  readonly format: "shakeflake-sqlite-backup";
  readonly formatVersion: 1;
  readonly createdAt: string;
  readonly pagesCopied: number;
  readonly sha256: string;
}

export interface SqliteBackupProgress {
  readonly remainingPages: number;
  readonly totalPages: number;
}

export interface SqliteBackupOptions {
  /** Number of pages copied per native SQLite backup step. Defaults to 100. */
  readonly rate?: number;
  /** Synchronous progress observer. It must return promptly and must not throw. */
  readonly onProgress?: (progress: SqliteBackupProgress) => void;
}

export interface SqliteBackupResult {
  readonly destinationPath: string;
  readonly manifestPath: string;
  readonly pagesCopied: number;
  readonly sha256: string;
  readonly integrity: "ok";
  readonly durability: "file-synced-directory-sync-unsupported" | "file-and-directory-synced";
}

/** Resolve an entry through its existing parent directory, without following the final entry. */
async function resolveEntryPath(path: string): Promise<string> {
  const absolute = resolve(path);
  const parent = await realpath(dirname(absolute));
  return join(parent, basename(absolute));
}

function assertPath(value: string, name: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(name + " must be a non-empty path.");
  }
}

type DirectorySyncStatus = "synced" | "unsupported";

/** Publish a fully written same-filesystem file without replacing an existing entry. */
async function publishFileNoReplace(temporaryPath: string, destinationPath: string): Promise<void> {
  // link() atomically creates the destination name only when it is absent.
  // Unlike rename(), it cannot silently replace an existing backup or manifest.
  await link(temporaryPath, destinationPath);
  try { await unlink(temporaryPath); }
  catch {
    // The destination is already published and authoritative. A leftover
    // temporary hard link is harmless and can be inspected/cleaned separately.
  }
}

async function syncFile(path: string): Promise<void> {
  const handle = await open(path, "r+");
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function syncDirectory(path: string): Promise<DirectorySyncStatus> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    await handle.sync();
    return "synced";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (["EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(String(code))
      || (process.platform === "win32" && code === "EPERM")) {
      return "unsupported";
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

async function assertDistinctFileEntries(
  firstPath: string,
  firstLabel: string,
  secondPath: string,
  secondLabel: string
): Promise<void> {
  const [first, second] = await Promise.all([
    lstat(firstPath, { bigint: true }),
    lstat(secondPath, { bigint: true })
  ]);
  if (first.isFile() && second.isFile()
    && first.dev === second.dev && first.ino === second.ino) {
    throw new TypeError(firstLabel + " and " + secondLabel + " must refer to distinct files.");
  }
}

async function hashFile(path: string): Promise<string> {
  // Hash the opened file descriptor rather than reopening the pathname through
  // createReadStream(path). Compare the opened inode with the current directory
  // entry and verify metadata again after reading to detect ordinary concurrent
  // replacement or mutation during the digest operation.
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    const entry = await lstat(path, { bigint: true });
    if (!opened.isFile() || !entry.isFile()
      || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new Error("File changed during validation or is not a regular file.");
    }

    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }

    const after = await handle.stat({ bigint: true });
    const currentEntry = await lstat(path, { bigint: true });
    if (!currentEntry.isFile()
      || after.dev !== opened.dev || after.ino !== opened.ino
      || currentEntry.dev !== opened.dev || currentEntry.ino !== opened.ino
      || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs
      || after.ctimeNs !== opened.ctimeNs
      || currentEntry.size !== opened.size || currentEntry.mtimeNs !== opened.mtimeNs
      || currentEntry.ctimeNs !== opened.ctimeNs) {
      throw new Error("File changed while its SHA-256 digest was being computed.");
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

const MAX_BACKUP_MANIFEST_BYTES = 16 * 1024;

/**
 * Read the sidecar through one descriptor, rejecting symlinks, oversized
 * inputs, and ordinary path replacement or mutation during the read.
 */
async function readBackupManifest(path: string): Promise<string> {
  const entryBefore = await lstat(path, { bigint: true });
  if (!entryBefore.isFile()) throw new Error("SQLite backup manifest must be a regular, non-symlink file.");

  const handle = await open(path, "r");
  try {
    const metadata = await handle.stat({ bigint: true });
    if (!metadata.isFile()
      || metadata.dev !== entryBefore.dev || metadata.ino !== entryBefore.ino
      || metadata.size !== entryBefore.size
      || metadata.mtimeNs !== entryBefore.mtimeNs
      || metadata.ctimeNs !== entryBefore.ctimeNs) {
      throw new Error("SQLite backup manifest changed while it was being opened.");
    }
    if (metadata.size > BigInt(MAX_BACKUP_MANIFEST_BYTES)) {
      throw new Error("SQLite backup manifest exceeds the maximum supported size.");
    }

    const buffer = Buffer.allocUnsafe(MAX_BACKUP_MANIFEST_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_BACKUP_MANIFEST_BYTES) {
      throw new Error("SQLite backup manifest exceeds the maximum supported size.");
    }

    const metadataAfter = await handle.stat({ bigint: true });
    const entryAfter = await lstat(path, { bigint: true });
    if (!entryAfter.isFile()
      || metadataAfter.dev !== metadata.dev || metadataAfter.ino !== metadata.ino
      || entryAfter.dev !== metadata.dev || entryAfter.ino !== metadata.ino
      || metadataAfter.size !== metadata.size || metadataAfter.mtimeNs !== metadata.mtimeNs
      || metadataAfter.ctimeNs !== metadata.ctimeNs
      || entryAfter.size !== metadata.size || entryAfter.mtimeNs !== metadata.mtimeNs
      || entryAfter.ctimeNs !== metadata.ctimeNs) {
      throw new Error("SQLite backup manifest changed while it was being read.");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
  } finally {
    await handle.close();
  }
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
  const pathStat = await lstat(path);
  if (!pathStat.isFile()) {
    throw new Error("SQLite database path must be a regular, non-symlink file.");
  }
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
 * Bracket SQLite's path-based quick_check with descriptor-based digests.
 * This detects ordinary replacement or mutation during the check, but is not
 * an atomic snapshot: hostile namespace changes can still race the final check.
 */
async function assertSqliteIntegrityStable(path: string, expectedDigest?: string): Promise<void> {
  const before = await hashFile(path);
  if (expectedDigest !== undefined && before !== expectedDigest) {
    throw new Error("SQLite database SHA-256 digest does not match the expected value.");
  }
  await assertSqliteIntegrity(path);
  const after = await hashFile(path);
  if (after !== before) {
    throw new Error("SQLite database changed while its integrity check was running.");
  }
}

/**
 * Create a SQLite online backup, verify SQLite integrity, and write a SHA-256
 * sidecar manifest. Source-connection writes during backup may be reflected in
 * the result; callers needing a fixed application snapshot must quiesce writes.
 * The manifest detects later byte-level changes;
 * it is not signed and must be stored in a separately trusted location if an
 * attacker may modify both files.
 */
export async function backupSqliteDatabase(
  source: DatabaseSync,
  destinationPath: string,
  manifestPath = destinationPath + ".manifest.json",
  options: SqliteBackupOptions = {}
): Promise<SqliteBackupResult> {
  assertPath(destinationPath, "destinationPath");
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("options must be an object.");
  }
  if (options.rate !== undefined && (!Number.isSafeInteger(options.rate) || options.rate <= 0)) {
    throw new TypeError("options.rate must be a positive safe integer.");
  }
  if (options.onProgress !== undefined && typeof options.onProgress !== "function") {
    throw new TypeError("options.onProgress must be a function.");
  }
  assertPath(manifestPath, "manifestPath");
  const destination = resolve(destinationPath);
  const manifestDestination = resolve(manifestPath);
  if (destination === manifestDestination) {
    throw new TypeError("manifestPath must differ from destinationPath.");
  }
  const databaseTemporaryPath = join(dirname(destination), "." + basename(destination) + ".backup-" + randomUUID() + ".tmp");
  const manifestTemporaryPath = manifestDestination + ".tmp-" + randomUUID();
  let pagesCopied: number;
  let databaseDirectorySync: DirectorySyncStatus = "synced";
  let manifestDirectorySync: DirectorySyncStatus = "synced";
  try {
    // Keep partially copied bytes away from the published destination. A crash
    // may leave a uniquely named staging file, but it is not a generation.
    const nativeBackupOptions: { rate?: number; progress?: (progress: SqliteBackupProgress) => void } = {};
    if (options.rate !== undefined) nativeBackupOptions.rate = options.rate;
    if (options.onProgress !== undefined) {
      nativeBackupOptions.progress = progress => options.onProgress!(Object.freeze({
        remainingPages: progress.remainingPages,
        totalPages: progress.totalPages
      }));
    }
    pagesCopied = await backup(source, databaseTemporaryPath, nativeBackupOptions);
    if (!Number.isSafeInteger(pagesCopied) || pagesCopied < 0) {
      throw new Error("SQLite backup returned an invalid page count.");
    }
    await assertSqliteIntegrityStable(databaseTemporaryPath);
    await syncFile(databaseTemporaryPath);
    const sha256 = await hashFile(databaseTemporaryPath);
    const backupManifest: SqliteBackupManifest = Object.freeze({
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      pagesCopied,
      sha256
    });

    await publishFileNoReplace(databaseTemporaryPath, destination);
    databaseDirectorySync = await syncDirectory(dirname(destination));

    // Publish metadata only after the complete database is in place. An
    // interruption between these renames leaves an unmanifested database,
    // which verification and retention fail closed on.
    await writeFile(manifestTemporaryPath, JSON.stringify(backupManifest) + "\n", { flag: "wx" });
    await syncFile(manifestTemporaryPath);
    await publishFileNoReplace(manifestTemporaryPath, manifestDestination);
    manifestDirectorySync = await syncDirectory(dirname(manifestDestination));

    return Object.freeze({
      destinationPath,
      manifestPath,
      pagesCopied,
      sha256,
      integrity: "ok",
      durability: databaseDirectorySync === "synced" && manifestDirectorySync === "synced"
        ? "file-and-directory-synced"
        : "file-synced-directory-sync-unsupported"
    });
  } catch (error) {
    try { await unlink(databaseTemporaryPath); } catch { /* best-effort staging cleanup */ }
    try { await unlink(manifestTemporaryPath); } catch { /* best-effort staging cleanup */ }
    throw error;
  }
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
  if (resolve(destinationPath) === resolve(manifestPath)) {
    throw new TypeError("The backup database and manifest must be distinct paths.");
  }
  await assertDistinctFileEntries(
    destinationPath, "backup database",
    manifestPath, "backup manifest"
  );
  const raw = await readBackupManifest(manifestPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("SQLite backup manifest is not valid JSON.");
  }
  if (!isManifest(parsed)) {
    throw new Error("SQLite backup manifest has an invalid format.");
  }
  // The stable integrity check hashes before and after quick_check; its first
  // digest is compared with the manifest, avoiding a redundant full-file read.
  await assertSqliteIntegrityStable(destinationPath, parsed.sha256);
  return Object.freeze({ ...parsed });
}




interface SqliteRestoreJournal {
  readonly format: "shakeflake-sqlite-restore-journal";
  readonly version: 1;
  readonly targetPath: string;
  readonly stagedPath: string;
  readonly rollbackPath: string;
  readonly hadPreviousTarget: boolean;
  readonly phase: "prepared" | "previous-moved" | "installed";
  readonly manifest: SqliteBackupManifest;
}

async function writeRestoreJournal(
  path: string,
  journal: SqliteRestoreJournal,
  options: { readonly createOnly?: boolean } = {}
): Promise<DirectorySyncStatus> {
  const temporary = path + ".tmp-" + randomUUID();
  let temporaryCreated = false;
  try {
    await writeFile(temporary, JSON.stringify(journal) + "\n", { flag: "wx" });
    temporaryCreated = true;
    await syncFile(temporary);
    if (options.createOnly) {
      // link() publishes the fully synced file atomically without replacing an
      // existing journal. This closes the exists-then-rename overwrite race.
      await link(temporary, path);
      try { await unlink(temporary); } catch { /* published journal is authoritative; temp is an orphan */ }
    } else {
      await rename(temporary, path);
    }
    return await syncDirectory(dirname(resolve(path)));
  } catch (error) {
    // Only remove a temporary entry after exclusive creation succeeded. If wx
    // failed with EEXIST, the pre-existing occupant is not ours to delete.
    if (temporaryCreated) {
      try { await unlink(temporary); } catch { /* best-effort temporary-file cleanup */ }
    }
    throw error;
  }
}

async function cleanupOrphanedRestoreTemporaryFiles(targetPath: string): Promise<void> {
  const directory = dirname(targetPath);
  const targetName = basename(targetPath);
  const stagedPrefix = "." + targetName + ".restore-";
  const journalPrefix = targetName + ".restore-journal.json.tmp-";
  const manifestPrefix = "." + targetName + ".rollback-manifest-";
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  let entries: Array<{ readonly name: string; isFile(): boolean }>;
  try { entries = await readdir(directory, { withFileTypes: true, encoding: "utf8" }); }
  catch { return; }

  let removed = false;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const stagedToken = entry.name.startsWith(stagedPrefix)
      ? entry.name.slice(stagedPrefix.length).replace(/\.tmp$/, "")
      : null;
    const journalToken = entry.name.startsWith(journalPrefix)
      ? entry.name.slice(journalPrefix.length)
      : null;
    const manifestToken = entry.name.startsWith(manifestPrefix) && entry.name.endsWith(".tmp")
      ? entry.name.slice(manifestPrefix.length, -".tmp".length)
      : null;
    if ((stagedToken !== null && uuidPattern.test(stagedToken))
      || (journalToken !== null && uuidPattern.test(journalToken))
      || (manifestToken !== null && uuidPattern.test(manifestToken))) {
      try { await unlink(join(directory, entry.name)); removed = true; } catch { /* best-effort orphan cleanup */ }
    }
  }
  if (removed) await syncDirectory(directory);
}

async function assertRegularFileOrAbsent(path: string, label: string): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) {
      throw new Error(label + " exists but is not a regular file; refusing to replace it.");
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function assertPathAbsent(path: string, label: string): Promise<void> {
  if (await exists(path)) {
    throw new Error(label + " already exists; refusing to overwrite it.");
  }
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function assertNoSqliteSidecars(targetPath: string): Promise<void> {
  for (const sidecar of [targetPath + "-journal", targetPath + "-wal", targetPath + "-shm"]) {
    try {
      await lstat(sidecar);
      throw new Error("Restore target has SQLite sidecar files; close all connections and resolve them before restoring.");
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Restore target")) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

const MAX_RESTORE_JOURNAL_BYTES = 64 * 1024;

/** Read a journal through one file handle with a strict byte ceiling. */
async function readRestoreJournal(path: string): Promise<unknown> {
  // fstat() alone follows a symlink opened by path. Check the directory entry
  // first, then bind it to the opened descriptor and recheck after reading.
  // This rejects observed symlinks and ordinary path replacement, but is not
  // an atomic open-no-follow primitive against a hostile concurrent writer.
  const entryBefore = await lstat(path, { bigint: true });
  if (!entryBefore.isFile()) throw new Error("Restore journal is not a regular file.");

  const handle = await open(path, "r");
  try {
    const metadata = await handle.stat({ bigint: true });
    if (!metadata.isFile()
      || metadata.dev !== entryBefore.dev || metadata.ino !== entryBefore.ino
      || metadata.size !== entryBefore.size
      || metadata.mtimeNs !== entryBefore.mtimeNs
      || metadata.ctimeNs !== entryBefore.ctimeNs) {
      throw new Error("Restore journal changed while it was being opened.");
    }
    if (metadata.size > BigInt(MAX_RESTORE_JOURNAL_BYTES)) {
      throw new Error("Restore journal exceeds the maximum supported size.");
    }
    const buffer = Buffer.allocUnsafe(MAX_RESTORE_JOURNAL_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_RESTORE_JOURNAL_BYTES) {
      throw new Error("Restore journal exceeds the maximum supported size.");
    }

    const metadataAfter = await handle.stat({ bigint: true });
    const entryAfter = await lstat(path, { bigint: true });
    if (!entryAfter.isFile()
      || metadataAfter.dev !== metadata.dev || metadataAfter.ino !== metadata.ino
      || entryAfter.dev !== metadata.dev || entryAfter.ino !== metadata.ino
      || metadataAfter.size !== metadata.size || metadataAfter.mtimeNs !== metadata.mtimeNs
      || metadataAfter.ctimeNs !== metadata.ctimeNs
      || entryAfter.size !== metadata.size || entryAfter.mtimeNs !== metadata.mtimeNs
      || entryAfter.ctimeNs !== metadata.ctimeNs) {
      throw new Error("Restore journal changed while it was being read.");
    }

    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
    return JSON.parse(text) as unknown;
  } finally {
    await handle.close();
  }
}

function isRestoreJournal(value: unknown, targetPath: string): value is SqliteRestoreJournal {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).sort().join(",") ===
      "format,hadPreviousTarget,manifest,phase,rollbackPath,stagedPath,targetPath,version"
    && record.format === "shakeflake-sqlite-restore-journal"
    && record.version === 1
    && record.targetPath === targetPath
    && typeof record.stagedPath === "string"
    && typeof record.rollbackPath === "string"
    && (() => {
      const staged = resolve(record.stagedPath);
      const rollback = resolve(record.rollbackPath);
      const stagedMatch = staged.match(/^(.+)\.restore-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.tmp$/);
      const rollbackMatch = rollback.match(/^(.+)\.rollback-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.sqlite$/);
      return stagedMatch !== null
        && rollbackMatch !== null
        && stagedMatch[1] === join(dirname(targetPath), "." + basename(targetPath))
        && rollbackMatch[1] === targetPath
        && stagedMatch[2] === rollbackMatch[2];
    })()
    && typeof record.hadPreviousTarget === "boolean"
    // The implementation publishes previous-moved only after moving an
    // existing target to its rollback path. A restore that began without a
    // target can transition directly from prepared to installed.
    && !(record.hadPreviousTarget === false && record.phase === "previous-moved")
    && ["prepared", "previous-moved", "installed"].includes(String(record.phase))
    && isManifest(record.manifest);
}

async function matchesManifest(path: string, manifest: SqliteBackupManifest): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) return false;
    if (await hashFile(path) !== manifest.sha256) return false;
    await assertSqliteIntegrityStable(path, manifest.sha256);
    return true;
  } catch {
    return false;
  }
}

export interface SqliteBackupRestoreRecoveryResult {
  readonly status: "nothing-to-recover" | "completed" | "rolled-back" | "manual-intervention";
  readonly targetPath: string;
  readonly rollbackPath: string | null;
  readonly reason: string | null;
}

/**
 * Reconcile an interrupted restore using its durable sidecar journal.
 * Does not delete a retained rollback database.
 */
async function recoverSqliteBackupRestoreUnlocked(
  targetPath: string
): Promise<SqliteBackupRestoreRecoveryResult> {
  assertPath(targetPath, "targetPath");
  // The public entry point resolves this path before acquiring the target lock.
  // Do not resolve again here: lock and mutations must share one pinned path.
  const target = resolve(targetPath);
  const journalPath = target + ".restore-journal.json";
  if (!await exists(journalPath)) {
    // No target move can occur before the initial journal rename completes.
    // With restore operations serialized by the caller, matching temporary
    // files are therefore safe to remove as interrupted pre-journal artifacts.
    await cleanupOrphanedRestoreTemporaryFiles(target);
    return Object.freeze({ status: "nothing-to-recover", targetPath: target, rollbackPath: null, reason: null });
  }

  let parsed: unknown;
  try {
    parsed = await readRestoreJournal(journalPath);
  } catch {
    return Object.freeze({ status: "manual-intervention", targetPath: target, rollbackPath: null, reason: "Restore journal is unreadable." });
  }
  if (!isRestoreJournal(parsed, target)) {
    return Object.freeze({ status: "manual-intervention", targetPath: target, rollbackPath: null, reason: "Restore journal has an invalid format or target binding." });
  }

  try {
    await assertNoSqliteSidecars(target);
  } catch (error) {
    return Object.freeze({
      status: "manual-intervention",
      targetPath: target,
      rollbackPath: parsed.hadPreviousTarget ? parsed.rollbackPath : null,
      reason: error instanceof Error ? error.message : "SQLite sidecar files prevent restore recovery."
    });
  }

  const journal = parsed;
  const targetExists = await exists(target);
  const rollbackExists = await exists(journal.rollbackPath);
  const stagedExists = await exists(journal.stagedPath);
  try {
    if (targetExists) {
      const targetEntry = await lstat(target);
      // An unexpected target occupant can be moved aside without following it
      // when a validated rollback candidate exists. Without that rollback,
      // never accept a symlink or directory as the installed database.
      if (!targetEntry.isFile() && !(journal.hadPreviousTarget && rollbackExists)) {
        throw new Error("Recovery target exists but is not a regular file.");
      }
    }
  } catch (error) {
    return Object.freeze({
      status: "manual-intervention",
      targetPath: target,
      rollbackPath: rollbackExists ? journal.rollbackPath : null,
      reason: error instanceof Error ? error.message : "A recovery candidate is not a regular file."
    });
  }

  if (targetExists && await matchesManifest(target, journal.manifest)) {
    // The installed target is sufficient to complete recovery. Only advertise
    // a retained rollback path when that candidate independently passes
    // SQLite integrity validation; preserve an invalid artifact for inspection.
    let retainedRollbackPath: string | null = null;
    let rollbackWarning: string | null = null;
    if (journal.hadPreviousTarget && rollbackExists) {
      try {
        const rollbackDigest = await hashFile(journal.rollbackPath);
        await assertSqliteIntegrityStable(journal.rollbackPath, rollbackDigest);
        retainedRollbackPath = journal.rollbackPath;
      } catch {
        rollbackWarning = "The installed target is valid, but the retained rollback candidate failed file or SQLite integrity validation and was preserved for manual inspection.";
      }
    }
    try { if (stagedExists) await unlink(journal.stagedPath); } catch { /* retained for manual cleanup */ }
    await unlink(journalPath);
    await syncDirectory(dirname(target));
    await cleanupOrphanedRestoreTemporaryFiles(target);
    return Object.freeze({
      status: "completed",
      targetPath: target,
      rollbackPath: retainedRollbackPath,
      reason: rollbackWarning
    });
  }

  if (journal.hadPreviousTarget && rollbackExists) {
    // Reject symlinks and non-regular entries explicitly before hashing. The
    // hash helper also fails closed, but this preserves a useful diagnostic.
    try {
      await assertRegularFileOrAbsent(journal.rollbackPath, "Rollback candidate");
    } catch (error) {
      return Object.freeze({
        status: "manual-intervention",
        targetPath: target,
        rollbackPath: journal.rollbackPath,
        reason: error instanceof Error ? error.message : "Rollback candidate is not a regular file."
      });
    }
    // Never replace the target with an untrusted path occupant (for example,
    // a directory or truncated file) merely because the rollback name exists.
    // Validate before deleting or renaming anything so failure is non-mutating.
    let rollbackDigest: string;
    try {
      rollbackDigest = await hashFile(journal.rollbackPath);
      await assertSqliteIntegrityStable(journal.rollbackPath, rollbackDigest);
    } catch {
      return Object.freeze({
        status: "manual-intervention",
        targetPath: target,
        rollbackPath: journal.rollbackPath,
        reason: "The retained rollback candidate failed SQLite integrity validation; no files were changed."
      });
    }
    let preservedTargetPath: string | null = null;
    try {
      // Never unlink an unexpected target occupant. It may be a partially
      // installed database or another recoverable artifact. Move it aside
      // under a fresh, non-overwriting name before installing the validated
      // rollback candidate. If the second rename fails, both databases remain
      // available and the journal plus rollback candidate allow a safe retry.
      if (targetExists) {
        preservedTargetPath = target + ".recovery-conflict-" + randomUUID() + ".sqlite";
        await assertPathAbsent(preservedTargetPath, "Recovery conflict destination");
        await rename(target, preservedTargetPath);
        await syncDirectory(dirname(target));
      }
      await assertPathAbsent(target, "Restore target");
      await rename(journal.rollbackPath, target);
      await syncDirectory(dirname(target));
      try {
        // Recheck the exact bytes validated above after the path-based rename.
        // This detects ordinary candidate replacement between validation and
        // installation; it does not make hostile namespace races impossible.
        await assertSqliteIntegrityStable(target, rollbackDigest);
      } catch (error) {
        // If the candidate changed before rename, put the moved file back at
        // its journal-owned path so recovery remains fail-closed and retryable.
        await assertPathAbsent(journal.rollbackPath, "Rollback candidate");
        await rename(target, journal.rollbackPath);
        await syncDirectory(dirname(target));
        throw error;
      }
    } catch {
      // Keep the journal and all remaining files so the caller can repair the
      // filesystem condition and retry recovery without losing either candidate.
      return Object.freeze({
        status: "manual-intervention",
        targetPath: target,
        rollbackPath: await exists(journal.rollbackPath) ? journal.rollbackPath : null,
        reason: preservedTargetPath === null
          ? "Rollback replacement could not be completed; recovery state was preserved for a later retry."
          : "The previous target was preserved at " + preservedTargetPath + "; rollback installation needs manual recovery."
      });
    }
    try { if (stagedExists) await unlink(journal.stagedPath); } catch { /* retained for manual cleanup */ }
    await unlink(journalPath);
    await syncDirectory(dirname(target));
    await cleanupOrphanedRestoreTemporaryFiles(target);
    return Object.freeze({ status: "rolled-back", targetPath: target, rollbackPath: null, reason: null });
  }

  // In the prepared phase the old target has not yet been moved. Its continued
  // presence with no rollback file is therefore a safe pre-install state.
  if (journal.hadPreviousTarget && targetExists && !rollbackExists && journal.phase === "prepared") {
    try { await assertSqliteIntegrityStable(target); }
    catch {
      return Object.freeze({
        status: "manual-intervention", targetPath: target, rollbackPath: null,
        reason: "The original target is not a valid SQLite database; the prepared journal was preserved."
      });
    }
    try { if (stagedExists) await unlink(journal.stagedPath); } catch { /* retained for manual cleanup */ }
    await unlink(journalPath);
    await syncDirectory(dirname(target));
    await cleanupOrphanedRestoreTemporaryFiles(target);
    return Object.freeze({ status: "rolled-back", targetPath: target, rollbackPath: null, reason: null });
  }

  // The restore operation may have moved the previous target back successfully
  // but failed before deleting its journal. With no rollback file left, a valid
  // target is the only remaining database; retain it and clear the stale journal.
  if (journal.hadPreviousTarget && targetExists && !rollbackExists && journal.phase === "previous-moved") {
    try { await assertSqliteIntegrityStable(target); }
    catch {
      return Object.freeze({
        status: "manual-intervention", targetPath: target, rollbackPath: null,
        reason: "The target is not a valid SQLite database after an interrupted rollback; the journal was preserved."
      });
    }
    try { if (stagedExists) await unlink(journal.stagedPath); } catch { /* retained for manual cleanup */ }
    await unlink(journalPath);
    await syncDirectory(dirname(target));
    await cleanupOrphanedRestoreTemporaryFiles(target);
    return Object.freeze({ status: "rolled-back", targetPath: target, rollbackPath: null, reason: null });
  }

  if (!journal.hadPreviousTarget && !targetExists) {
    try { if (stagedExists) await unlink(journal.stagedPath); } catch { /* retained for manual cleanup */ }
    await unlink(journalPath);
    await syncDirectory(dirname(target));
    await cleanupOrphanedRestoreTemporaryFiles(target);
    return Object.freeze({ status: "rolled-back", targetPath: target, rollbackPath: null, reason: null });
  }

  return Object.freeze({
    status: "manual-intervention",
    targetPath: target,
    rollbackPath: rollbackExists ? journal.rollbackPath : null,
    reason: "Neither the installed target nor a safe rollback state could be established."
  });
}

export async function recoverSqliteBackupRestore(
  targetPath: string
): Promise<SqliteBackupRestoreRecoveryResult> {
  assertPath(targetPath, "targetPath");
  const target = await resolveEntryPath(targetPath);
  return withSqliteFilesystemLock(target + ".shakeflake-operation.lock", () =>
    recoverSqliteBackupRestoreUnlocked(target)
  );
}

export interface SqliteBackupRestoreState {
  /** Journal parsing status only; valid does not by itself mean recovery is possible. */
  readonly status: "none" | "valid" | "invalid";
  readonly targetPath: string;
  readonly journalPath: string;
  readonly phase: SqliteRestoreJournal["phase"] | null;
  readonly hadPreviousTarget: boolean | null;
  readonly stagedExists: boolean | null;
  readonly rollbackExists: boolean | null;
  /** Read-only assessment of whether the observed artifacts provide a supported recovery path. */
  readonly recoveryAssessment: "not-required" | "recoverable" | "manual-intervention";
  readonly recoveryAssessmentReason: string | null;
  readonly error: string | null;
}

type RestoreEntryKind = "absent" | "regular-file" | "non-regular";

async function inspectRestoreEntryKind(path: string): Promise<RestoreEntryKind> {
  try {
    const entry = await lstat(path);
    return entry.isFile() ? "regular-file" : "non-regular";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
}

/**
 * Assess the currently observed recovery candidates without changing files.
 * This validates only the candidate needed for the selected recovery path;
 * it is a point-in-time diagnostic, not a reservation or guarantee that a
 * later recovery operation will succeed.
 */
async function assessRestoreRecovery(
  target: string,
  journal: SqliteRestoreJournal
): Promise<{ assessment: "recoverable" | "manual-intervention"; reason: string | null }> {
  try {
    const [targetKind, stagedKind, rollbackKind] = await Promise.all([
      inspectRestoreEntryKind(target),
      inspectRestoreEntryKind(journal.stagedPath),
      inspectRestoreEntryKind(journal.rollbackPath)
    ]);

    if (rollbackKind === "non-regular") {
      return { assessment: "manual-intervention", reason: "The rollback path is not a regular file." };
    }
    if (targetKind === "non-regular" && !(journal.hadPreviousTarget && rollbackKind === "regular-file")) {
      return { assessment: "manual-intervention", reason: "The target is not a regular file and no validated rollback path is available." };
    }

    // The installed backup is the preferred completion path, even if a
    // staged file remains from an interrupted publication.
    if (targetKind === "regular-file" && await matchesManifest(target, journal.manifest)) {
      return { assessment: "recoverable", reason: "The target matches the journal's backup manifest and passes SQLite integrity validation." };
    }

    if (journal.hadPreviousTarget && rollbackKind === "regular-file") {
      const rollbackDigest = await hashFile(journal.rollbackPath);
      await assertSqliteIntegrityStable(journal.rollbackPath, rollbackDigest);
      return { assessment: "recoverable", reason: "A regular rollback candidate passes SQLite integrity validation." };
    }

    if (journal.hadPreviousTarget && targetKind === "regular-file"
      && rollbackKind === "absent"
      && (journal.phase === "prepared" || journal.phase === "previous-moved")) {
      await assertSqliteIntegrityStable(target);
      return { assessment: "recoverable", reason: "The existing target is a valid SQLite database for the journal phase; recovery can retain it." };
    }

    if (!journal.hadPreviousTarget && targetKind === "absent") {
      return { assessment: "recoverable", reason: "The restore began without a previous target and no target is installed; recovery can abandon the interrupted restore." };
    }

    // stagedKind is intentionally observed even though staged bytes alone are
    // never sufficient to reconstruct or authorize a target database.
    void stagedKind;
    return { assessment: "manual-intervention", reason: "The observed target and rollback artifacts do not match a supported recovery state." };
  } catch {
    return { assessment: "manual-intervention", reason: "A required recovery candidate is missing, unreadable, non-regular, or failed SQLite integrity validation." };
  }
}

/** Inspect a restore journal and assess recovery candidates without mutation. */
export async function inspectSqliteBackupRestoreState(
  targetPath: string
): Promise<SqliteBackupRestoreState> {
  assertPath(targetPath, "targetPath");
  const target = await resolveEntryPath(targetPath);
  const journalPath = target + ".restore-journal.json";
  if (!await exists(journalPath)) {
    return Object.freeze({
      status: "none", targetPath: target, journalPath, phase: null,
      hadPreviousTarget: null, stagedExists: null, rollbackExists: null,
      recoveryAssessment: "not-required", recoveryAssessmentReason: null, error: null
    });
  }
  let parsed: unknown;
  try {
    parsed = await readRestoreJournal(journalPath);
  } catch {
    return Object.freeze({
      status: "invalid", targetPath: target, journalPath, phase: null,
      hadPreviousTarget: null, stagedExists: null, rollbackExists: null,
      recoveryAssessment: "manual-intervention",
      recoveryAssessmentReason: "The restore journal cannot be safely parsed.",
      error: "Restore journal is unreadable."
    });
  }
  if (!isRestoreJournal(parsed, target)) {
    return Object.freeze({
      status: "invalid", targetPath: target, journalPath, phase: null,
      hadPreviousTarget: null, stagedExists: null, rollbackExists: null,
      recoveryAssessment: "manual-intervention",
      recoveryAssessmentReason: "The restore journal schema or target binding is invalid.",
      error: "Restore journal has an invalid format or target binding."
    });
  }
  const [stagedKind, rollbackKind, assessment] = await Promise.all([
    inspectRestoreEntryKind(parsed.stagedPath),
    inspectRestoreEntryKind(parsed.rollbackPath),
    assessRestoreRecovery(target, parsed)
  ]);
  return Object.freeze({
    status: "valid", targetPath: target, journalPath, phase: parsed.phase,
    hadPreviousTarget: parsed.hadPreviousTarget,
    stagedExists: stagedKind !== "absent",
    rollbackExists: rollbackKind !== "absent",
    recoveryAssessment: assessment.assessment,
    recoveryAssessmentReason: assessment.reason,
    error: null
  });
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
 * The previous database is retained at rollbackPath after success. Files are
 * fsynced before publication; directory fsync is attempted but may be
 * unsupported by the host filesystem, so universal power-loss durability is
 * not guaranteed.
 */
async function restoreSqliteBackupUnlocked(
  backupPath: string,
  targetPath: string,
  manifestPath = backupPath + ".manifest.json"
): Promise<SqliteBackupRestoreResult> {
  assertPath(backupPath, "backupPath");
  assertPath(targetPath, "targetPath");
  assertPath(manifestPath, "manifestPath");
  // Public entry points resolve these entries through their physical parent
  // directories before acquiring the target lock. Keep these exact paths:
  // resolving again here could redirect work after the lock was acquired.
  const source = resolve(backupPath);
  const target = resolve(targetPath);
  const manifestPathResolved = resolve(manifestPath);
  if (source === target || manifestPathResolved === target || source === manifestPathResolved) {
    throw new TypeError("The backup, manifest, and restore target must be distinct paths.");
  }

  // Verify the source before creating or moving any target-side files.
  const manifest = await verifySqliteBackup(source, manifestPathResolved);
  const targetDirectory = dirname(target);
  const token = randomUUID();
  const stagedPath = join(targetDirectory, "." + basename(target) + ".restore-" + token + ".tmp");
  const rollbackPath = target + ".rollback-" + token + ".sqlite";
  const journalPath = target + ".restore-journal.json";
  if (await exists(journalPath)) {
    throw new Error("An unfinished restore journal already exists; call recoverSqliteBackupRestore() first.");
  }
  let previousMoved = false;
  let hadPreviousTarget = false;
  let journalWritten = false;
  let stagedCreated = false;

  try {
    await assertNoSqliteSidecars(target);

    // UUID names are collision-resistant, but still use exclusive creation
    // so a pre-existing occupant is never overwritten.
    await copyFile(source, stagedPath, constants.COPYFILE_EXCL);
    stagedCreated = true;
    await syncFile(stagedPath);
    // Bind the staged bytes to the exact manifest snapshot verified above.
    // Re-reading manifestPath here would permit a manifest replacement between
    // source verification and staging to change the restore's trust basis.
    if (await hashFile(stagedPath) !== manifest.sha256) {
      throw new Error("Staged SQLite backup SHA-256 digest does not match the verified manifest snapshot.");
    }
    await assertSqliteIntegrityStable(stagedPath, manifest.sha256);
    hadPreviousTarget = await assertRegularFileOrAbsent(target, "Restore target");
    if (hadPreviousTarget) {
      await assertDistinctFileEntries(source, "backup database", target, "restore target");
      await assertDistinctFileEntries(manifestPathResolved, "backup manifest", target, "restore target");
    }
    await assertPathAbsent(rollbackPath, "Rollback destination");
    const journal: SqliteRestoreJournal = Object.freeze({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath: target,
      stagedPath,
      rollbackPath,
      hadPreviousTarget,
      phase: "prepared",
      manifest
    });
    // From this point onward, preserve staging even if publication reports
    // an error: the journal may already have been linked into place.
    journalWritten = true;
    await writeRestoreJournal(journalPath, journal, { createOnly: true });

    if (hadPreviousTarget) {
      await rename(target, rollbackPath);
      await syncDirectory(targetDirectory);
      previousMoved = true;
      await writeRestoreJournal(journalPath, Object.freeze({ ...journal, phase: "previous-moved" }));
    }

    try {
      await rename(stagedPath, target);
      await syncDirectory(targetDirectory);
      // Verify that the installed path still contains the exact staged backup
      // bytes bound to the manifest before the journal can declare it installed.
      // This detects ordinary staged-path replacement before the rename; it is
      // not an atomic no-follow rename against hostile namespace races.
      await assertSqliteIntegrityStable(target, manifest.sha256);
      await writeRestoreJournal(journalPath, Object.freeze({ ...journal, phase: "installed" }));
    } catch (restoreError) {
      // Do not perform a second, best-effort rollback here: if unlink/rename
      // fails midway it can destroy the only recoverable state. The journal
      // and both candidate paths remain available to recoverSqliteBackupRestore.
      // That routine distinguishes a fully installed verified target from a
      // failed candidate and validates the retained rollback before replacing it.
      throw restoreError;
    }

    await unlink(journalPath);
    await syncDirectory(targetDirectory);
    journalWritten = false;
    // A create-only journal publication can leave its temporary hard link
    // behind if unlinking that name failed after the journal link succeeded.
    // Once the journal commit is durable, reconcile only recognized UUID-scoped
    // temporary entries while still holding this target's operation lock.
    await cleanupOrphanedRestoreTemporaryFiles(target);
    return Object.freeze({
      restoredPath: target,
      rollbackPath: previousMoved ? rollbackPath : null,
      manifest,
      integrity: "ok"
    });
  } finally {
    // If a journal exists, leave staged/rollback files intact for explicit recovery.
    if (!journalWritten && stagedCreated) {
      try { await unlink(stagedPath); } catch { /* staged file may already have been renamed */ }
    }
  }
}

/**
 * Explicitly restore one retained rollback database over its exact target.
 * The rollback file is retained; the current target is preserved as a new
 * rollback file by the ordinary restore journal protocol.
 */
export function rollbackSqliteBackup(
  targetPath: string,
  rollbackPath: string
): Promise<SqliteBackupRestoreResult> {
  assertPath(targetPath, "targetPath");
  assertPath(rollbackPath, "rollbackPath");
  // Preserve synchronous rejection for malformed rollback filenames.
  const lexicalTarget = resolve(targetPath);
  const lexicalSource = resolve(rollbackPath);
  const expectedPrefix = basename(lexicalTarget) + ".rollback-";
  const lexicalName = basename(lexicalSource);
  if (!lexicalName.startsWith(expectedPrefix)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.sqlite$/i
      .test(lexicalName.slice(expectedPrefix.length))) {
    throw new TypeError("rollbackPath must identify an exact rollback file generated for this target.");
  }

  return Promise.all([
    resolveEntryPath(targetPath),
    resolveEntryPath(rollbackPath)
  ]).then(([target, source]) => {
    if (target === source || dirname(target) !== dirname(source)) {
      throw new TypeError("Rollback source must be a distinct rollback file beside the target.");
    }
    return withSqliteFilesystemLock(target + ".shakeflake-operation.lock", async () => {
    const sourceStat = await lstat(source);
    if (!sourceStat.isFile()) {
      throw new Error("Rollback source must be a regular file; symbolic links and other filesystem objects are not accepted.");
    }
    const digest = await hashFile(source);
    await assertSqliteIntegrityStable(source, digest);
    const manifestPath = join(dirname(target), "." + basename(target) + ".rollback-manifest-" + randomUUID() + ".tmp");
    const manifest: SqliteBackupManifest = Object.freeze({
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      pagesCopied: 0,
      sha256: digest
    });
    let manifestCreated = false;
    try {
      await writeFile(manifestPath, JSON.stringify(manifest) + "\n", { flag: "wx" });
      manifestCreated = true;
      await syncFile(manifestPath);
      return await restoreSqliteBackupUnlocked(source, target, manifestPath);
    } finally {
      if (manifestCreated) {
        try {
          await unlink(manifestPath);
          // If the shared restore cleanup could not unlink this manifest but
          // the final retry succeeds, persist that directory-entry removal.
          await syncDirectory(dirname(target));
        } catch { /* best-effort temporary manifest cleanup must not mask the restore result */ }
      }
    }
    });
  });
}

/** Restore under an exclusive target-specific filesystem lock. */
export async function restoreSqliteBackup(
  backupPath: string,
  targetPath: string,
  manifestPath = backupPath + ".manifest.json"
): Promise<SqliteBackupRestoreResult> {
  assertPath(backupPath, "backupPath");
  assertPath(targetPath, "targetPath");
  assertPath(manifestPath, "manifestPath");
  const [source, target, manifest] = await Promise.all([
    resolveEntryPath(backupPath),
    resolveEntryPath(targetPath),
    resolveEntryPath(manifestPath)
  ]);
  return withSqliteFilesystemLock(target + ".shakeflake-operation.lock", () =>
    restoreSqliteBackupUnlocked(source, target, manifest)
  );
}


export interface SqliteRollbackFileInspection {
  readonly path: string;
  readonly status: "valid" | "invalid";
  readonly sizeBytes: number | null;
  readonly sha256: string | null;
  readonly error: string | null;
}

/**
 * Read-only inventory of rollback databases created for one exact target path.
 * A successful quick_check establishes SQLite structural integrity only; no
 * historical digest or semantic equivalence is implied.
 */
export async function listSqliteRollbackFiles(
  targetPath: string
): Promise<readonly SqliteRollbackFileInspection[]> {
  assertPath(targetPath, "targetPath");
  const target = await resolveEntryPath(targetPath);
  const prefix = basename(target) + ".rollback-";
  const suffix = ".sqlite";
  const entries = await readdir(dirname(target), { withFileTypes: true });
  const candidates = entries
    .filter(entry => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(suffix))
    .filter(entry => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.sqlite$/i.test(entry.name.slice(prefix.length)))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const results = await Promise.all(candidates.map(async name => {
    const path = join(dirname(target), name);
    let sizeBytes: number | null = null;
    try { sizeBytes = (await stat(path)).size; } catch { /* report validation failure below */ }
    try {
      const sha256 = await hashFile(path);
      await assertSqliteIntegrityStable(path, sha256);
      return Object.freeze({ path, status: "valid" as const, sizeBytes, sha256, error: null });
    } catch (error) {
      return Object.freeze({
        path, status: "invalid" as const, sizeBytes, sha256: null,
        error: error instanceof Error ? error.message : "Unknown rollback validation failure."
      });
    }
  }));
  return Object.freeze(results);
}
