import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { withSqliteFilesystemLock } from "./filesystem-lock.js";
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

export class SqliteBackupGenerationRetentionError extends AggregateError {
  readonly removedGenerations: readonly string[];

  constructor(errors: readonly unknown[], removedGenerations: readonly string[]) {
    super(errors, "One or more obsolete SQLite backup generations could not be removed.");
    this.name = "SqliteBackupGenerationRetentionError";
    this.removedGenerations = Object.freeze([...removedGenerations]);
  }
}

export class SqliteBackupGenerationRemovalError extends Error {
  readonly generationId: string;
  readonly failedStage: "database" | "manifest";
  readonly databaseRemoved: boolean;
  readonly manifestRemoved = false;
  readonly cause: unknown;

  constructor(
    generationId: string,
    failedStage: "database" | "manifest",
    databaseRemoved: boolean,
    cause: unknown
  ) {
    super(`Failed to remove SQLite backup generation ${generationId} during ${failedStage} removal.`);
    this.name = "SqliteBackupGenerationRemovalError";
    this.generationId = generationId;
    this.failedStage = failedStage;
    this.databaseRemoved = databaseRemoved;
    this.cause = cause;
  }
}

const SAFE_PREFIX = /^[A-Za-z0-9_-]{1,64}$/;
const GENERATION_SUFFIX = /^(.+)-(\d{8}T\d{9}Z)-([a-f0-9-]{36})\.sqlite$/;

type FileIdentity = { readonly dev: bigint; readonly ino: bigint; readonly mtimeNs: bigint; readonly ctimeNs: bigint };

async function captureRegularFileIdentity(path: string): Promise<FileIdentity> {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile()) throw new Error("Refusing to remove a non-regular backup generation entry: " + path);
  return Object.freeze({ dev: info.dev, ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs });
}

async function assertFileIdentityUnchanged(path: string, expected: FileIdentity): Promise<void> {
  const current = await captureRegularFileIdentity(path);
  if (current.dev !== expected.dev || current.ino !== expected.ino || current.mtimeNs !== expected.mtimeNs || current.ctimeNs !== expected.ctimeNs) {
    throw new Error("Backup generation entry was replaced during retention: " + path);
  }
}

interface VerifiedRetentionCandidate {
  readonly name: string;
  readonly path: string;
  readonly databaseIdentity: FileIdentity;
  readonly manifestIdentity: FileIdentity;
}

/** Internal deletion primitive for deterministic filesystem failure tests. */
export async function removeObsoleteBackupGenerations(
  obsolete: readonly VerifiedRetentionCandidate[],
  unlinkFile: (path: string) => Promise<void> = unlink,
  initialFailures: readonly unknown[] = []
): Promise<readonly string[]> {
  const removedGenerations: string[] = [];
  const failures: unknown[] = [...initialFailures];
  for (const generation of obsolete) {
    // Restore/rollback operations lock the exact target path. Acquire that
    // same lock before the final identity checks and unlink operations so a
    // verified generation cannot be moved or replaced while retention prunes it.
    let candidatePath: string;
    try {
      const absolutePath = resolve(generation.path);
      candidatePath = join(await realpath(dirname(absolutePath)), basename(absolutePath));
      await withSqliteFilesystemLock(candidatePath + ".shakeflake-operation.lock", async () => {
        let databaseRemoved = false;
        const manifestPath = candidatePath + ".manifest.json";
        // A generation may also be used as a restore target. Its durable
        // journal remains authoritative even when no operation currently
        // holds the target lock, so never prune a target awaiting recovery.
        try {
          await lstat(candidatePath + ".restore-journal.json");
          throw new Error("A restore journal exists for this backup generation; recovery must be completed before retention.");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            failures.push(new SqliteBackupGenerationRemovalError(
              generation.name.slice(0, -".sqlite".length), "database", false, error
            ));
            return;
          }
        }
        try {
          // Check both halves before deleting either one. In particular, a
          // manifest already changed since verification must not be discovered
          // only after its database has been removed.
          await assertFileIdentityUnchanged(manifestPath, generation.manifestIdentity);
        } catch (error) {
          failures.push(new SqliteBackupGenerationRemovalError(
            generation.name.slice(0, -".sqlite".length), "manifest", false, error
          ));
          return;
        }
        try {
          await assertFileIdentityUnchanged(candidatePath, generation.databaseIdentity);
          await unlinkFile(candidatePath);
          databaseRemoved = true;
        } catch (error) {
          failures.push(new SqliteBackupGenerationRemovalError(
            generation.name.slice(0, -".sqlite".length), "database", false, error
          ));
          return;
        }
        try {
          await assertFileIdentityUnchanged(manifestPath, generation.manifestIdentity);
          await unlinkFile(manifestPath);
          removedGenerations.push(generation.name);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            removedGenerations.push(generation.name);
          } else {
            failures.push(new SqliteBackupGenerationRemovalError(
              generation.name.slice(0, -".sqlite".length), "manifest", databaseRemoved, error
            ));
          }
        }
      });
    } catch (error) {
      // A target operation already in progress wins; leave the generation
      // intact and report the conflict rather than racing its restore journal.
      failures.push(new SqliteBackupGenerationRemovalError(
        generation.name.slice(0, -".sqlite".length), "database", false, error
      ));
    }
  }
  if (failures.length) throw new SqliteBackupGenerationRetentionError(failures, removedGenerations);
  return Object.freeze(removedGenerations);
}

/**
 * Create and verify a uniquely named backup generation before applying optional
 * retention. Invalid or incomplete older generations are never selected for
 * deletion. Retention is opt-in; no files are pruned when retain is omitted.
 * Concurrent rotations targeting the same directory/prefix are serialized by a fail-fast filesystem lock.
 */
async function createSqliteBackupGenerationUnlocked(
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
    // Do not remove either published path here. backupSqliteDatabase uses
    // create-only publication, so an EEXIST failure can mean that a path was
    // already owned by someone else. It also intentionally leaves a database
    // published before a manifest-publication failure as unverified evidence.
    // The listing API reports such a candidate as invalid; operator review can
    // decide whether it is safe to remove. Staging files are cleaned by the
    // lower-level backup helper.
    throw error;
  }

  const removedGenerations: string[] = [];
  if (retain !== undefined) {
    const names = await readdir(directoryPath);
    const candidates = names.flatMap(name => {
      const match = GENERATION_SUFFIX.exec(name);
      return match?.[1] === prefix ? [name] : [];
    }).sort((a, b) => b.localeCompare(a));

    const verified: Array<{ name: string; path: string; manifest: Awaited<ReturnType<typeof verifySqliteBackup>>; mtimeNs: bigint; databaseIdentity: FileIdentity; manifestIdentity: FileIdentity }> = [];
    const failures: unknown[] = [];
    for (const name of candidates) {
      const path = join(directoryPath, name);
      let databaseIdentity: FileIdentity;
      let manifestIdentity: FileIdentity;
      let manifest: Awaited<ReturnType<typeof verifySqliteBackup>>;
      try {
        databaseIdentity = await captureRegularFileIdentity(path);
        manifestIdentity = await captureRegularFileIdentity(path + ".manifest.json");
        manifest = await verifySqliteBackup(path, path + ".manifest.json");
      } catch {
        // Preserve corrupt, incomplete, or unmanifested generations for inspection.
        continue;
      }
      try {
        await assertFileIdentityUnchanged(path, databaseIdentity);
        await assertFileIdentityUnchanged(path + ".manifest.json", manifestIdentity);
      } catch (error) {
        // A verified candidate changed identity during inspection. Preserve it
        // and report the namespace race instead of silently treating it as invalid.
        failures.push(new SqliteBackupGenerationRemovalError(
          name.slice(0, -".sqlite".length), "database", false, error
        ));
        continue;
      }
      // Reuse the metadata captured by lstat before verification. A second
      // path-based stat here could fail or observe a replacement after the
      // identity checks, escaping the aggregated retention-failure path.
      verified.push({ name, path, manifest, mtimeNs: databaseIdentity.mtimeNs, databaseIdentity, manifestIdentity });
    }

    // Manifest creation time is the primary ordering signal. Filesystem mtime
    // breaks same-millisecond ties for generations created in rapid succession;
    // the ID is a final deterministic fallback if the filesystem clock ties too.
    // The generation created by this call must never be selected as obsolete,
    // even if the wall clock moved backwards or its manifest timestamp is stale.
    // It is the operation's newly verified output and must survive retention.
    const currentName = generationId + ".sqlite";
    verified.sort((a, b) => {
      if (a.name === currentName) return b.name === currentName ? 0 : -1;
      if (b.name === currentName) return 1;
      return b.manifest.createdAt.localeCompare(a.manifest.createdAt)
        || (a.mtimeNs === b.mtimeNs ? b.name.localeCompare(a.name) : a.mtimeNs > b.mtimeNs ? -1 : 1);
    });
    const obsolete = verified.slice(retain);
    removedGenerations.push(...await removeObsoleteBackupGenerations(obsolete, unlink, failures));
  }

  return Object.freeze({
    ...backupResult,
    generationId,
    removedGenerations: Object.freeze(removedGenerations)
  });
}

export async function createSqliteBackupGeneration(
  source: DatabaseSync,
  directoryPath: string,
  options: SqliteBackupGenerationOptions = {}
): Promise<SqliteBackupGenerationResult> {
  const prefix = options.prefix ?? "shakeflake";
  if (!SAFE_PREFIX.test(prefix)) throw new TypeError("prefix must contain 1-64 filesystem-safe characters.");
  if (typeof directoryPath !== "string" || !directoryPath.trim()) {
    throw new TypeError("directoryPath must be a non-empty path.");
  }
  await mkdir(directoryPath, { recursive: true });
  const lockPath = join(resolve(directoryPath), "." + prefix + ".rotation.lock");
  return withSqliteFilesystemLock(lockPath, () =>
    createSqliteBackupGenerationUnlocked(source, directoryPath, options)
  );
}

export interface SqliteBackupGenerationInspection {
  readonly generationId: string;
  readonly destinationPath: string;
  readonly manifestPath: string;
  readonly status: "verified" | "invalid";
  readonly manifest: Awaited<ReturnType<typeof verifySqliteBackup>> | null;
  readonly sizeBytes: number | null;
  readonly error: string | null;
}

export interface SqliteBackupTemporaryFileInspection {
  readonly name: string;
  /** Generation identity parsed from the staging filename; not proof of lifecycle state. */
  readonly generationId: string;
  readonly path: string;
  readonly kind: "database-staging" | "manifest-staging";
  readonly status: "regular-file" | "non-regular" | "unavailable";
  /** Point-in-time identity comparison with the corresponding published path. */
  readonly publishedEntryRelation: "absent" | "same-file" | "different-file" | "non-regular" | "unavailable";
  readonly sizeBytes: number | null;
  readonly error: string | null;
}

export interface SqliteBackupDirectoryInspection {
  readonly generations: readonly SqliteBackupGenerationInspection[];
  readonly temporaryFiles: readonly SqliteBackupTemporaryFileInspection[];
}

const UUID_SUFFIX = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

async function listSqliteBackupTemporaryFilesUnlocked(
  directoryPath: string,
  prefix: string
): Promise<readonly SqliteBackupTemporaryFileInspection[]> {
  const entries = await readdir(directoryPath, { withFileTypes: true });
  const databaseStaging = new RegExp("^\\.(" + prefix + "-\\d{8}T\\d{9}Z-" + UUID_SUFFIX
    + ")\\.sqlite\\.backup-" + UUID_SUFFIX + "\\.tmp$");
  const manifestStaging = new RegExp("^(" + prefix + "-\\d{8}T\\d{9}Z-" + UUID_SUFFIX
    + ")\\.sqlite\\.manifest\\.json\\.tmp-" + UUID_SUFFIX + "$");
  const candidates: Array<{ name: string; generationId: string; kind: "database-staging" | "manifest-staging" }> = [];
  for (const entry of entries) {
    const databaseMatch = databaseStaging.exec(entry.name);
    const manifestMatch = manifestStaging.exec(entry.name);
    if (databaseMatch?.[1]) candidates.push({ name: entry.name, generationId: databaseMatch[1], kind: "database-staging" });
    else if (manifestMatch?.[1]) candidates.push({ name: entry.name, generationId: manifestMatch[1], kind: "manifest-staging" });
  }
  const inspections = await Promise.all(candidates.map(async candidate => {
    const path = join(directoryPath, candidate.name);
    const publishedPath = join(directoryPath, candidate.generationId
      + (candidate.kind === "database-staging" ? ".sqlite" : ".sqlite.manifest.json"));
    try {
      const info = await lstat(path, { bigint: true });
      if (!info.isFile()) {
        return Object.freeze({
          ...candidate, path, status: "non-regular" as const,
          publishedEntryRelation: "unavailable" as const, sizeBytes: null,
          error: "Temporary backup entry is not a regular file."
        });
      }
      let publishedEntryRelation: SqliteBackupTemporaryFileInspection["publishedEntryRelation"];
      try {
        const published = await lstat(publishedPath, { bigint: true });
        publishedEntryRelation = !published.isFile() ? "non-regular"
          : published.dev === info.dev && published.ino === info.ino ? "same-file" : "different-file";
      } catch (error) {
        publishedEntryRelation = (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unavailable";
      }
      return Object.freeze({
        ...candidate, path, status: "regular-file" as const, publishedEntryRelation,
        sizeBytes: info.size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(info.size) : null, error: null
      });
    } catch (error) {
      return Object.freeze({
        ...candidate, path, status: "unavailable" as const,
        publishedEntryRelation: "unavailable" as const, sizeBytes: null,
        error: error instanceof Error ? error.message : "Temporary backup entry could not be inspected."
      });
    }
  }));
  inspections.sort((a, b) => a.name.localeCompare(b.name));
  return Object.freeze(inspections);
}

/**
 * Enumerate generation files for a prefix and verify each independently.
 * Invalid or incomplete files are returned as inspection results, not hidden.
 * This is a point-in-time filesystem scan, not a locked snapshot.
 */
async function listSqliteBackupGenerationsUnlocked(
  directoryPath: string,
  options: Pick<SqliteBackupGenerationOptions, "prefix"> = {}
): Promise<readonly SqliteBackupGenerationInspection[]> {
  if (typeof directoryPath !== "string" || !directoryPath.trim()) {
    throw new TypeError("directoryPath must be a non-empty path.");
  }
  const prefix = options.prefix ?? "shakeflake";
  if (!SAFE_PREFIX.test(prefix)) throw new TypeError("prefix must contain 1-64 filesystem-safe characters.");

  const entries = await readdir(directoryPath, { withFileTypes: true });
  const candidates = entries
    .filter(entry => entry.isFile() && GENERATION_SUFFIX.test(entry.name)
      && GENERATION_SUFFIX.exec(entry.name)?.[1] === prefix)
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a));
  const databaseNames = new Set(candidates);
  const orphanManifestNames = entries
    .filter(entry => entry.isFile() && entry.name.endsWith(".sqlite.manifest.json"))
    .map(entry => entry.name)
    .filter(name => {
      const databaseName = name.slice(0, -".manifest.json".length);
      const match = GENERATION_SUFFIX.exec(databaseName);
      return match?.[1] === prefix && !databaseNames.has(databaseName);
    });

  const inspections = await Promise.all(candidates.map(async name => {
    const destinationPath = join(directoryPath, name);
    const manifestPath = destinationPath + ".manifest.json";
    let sizeBytes: number | null = null;
    try {
      const info = await stat(destinationPath);
      sizeBytes = info.size;
    } catch {
      // A file can disappear between enumeration and inspection.
    }
    try {
      const manifest = await verifySqliteBackup(destinationPath, manifestPath);
      return Object.freeze({
        generationId: name.slice(0, -".sqlite".length),
        destinationPath,
        manifestPath,
        status: "verified" as const,
        manifest,
        sizeBytes,
        error: null
      });
    } catch (error) {
      return Object.freeze({
        generationId: name.slice(0, -".sqlite".length),
        destinationPath,
        manifestPath,
        status: "invalid" as const,
        manifest: null,
        sizeBytes,
        error: error instanceof Error ? error.message : "Unknown backup verification failure."
      });
    }
  }));
  for (const name of orphanManifestNames) {
    const destinationPath = join(directoryPath, name.slice(0, -".manifest.json".length));
    inspections.push(Object.freeze({
      generationId: name.slice(0, -".sqlite.manifest.json".length),
      destinationPath,
      manifestPath: destinationPath + ".manifest.json",
      status: "invalid" as const,
      manifest: null,
      sizeBytes: null,
      error: "Backup database file is missing; orphan manifest preserved for operator inspection."
    }));
  }

  inspections.sort((a, b) => {
    if (a.status === "verified" && b.status === "verified" && a.manifest && b.manifest) {
      return b.manifest.createdAt.localeCompare(a.manifest.createdAt)
        || b.generationId.localeCompare(a.generationId);
    }
    return b.generationId.localeCompare(a.generationId);
  });
  return Object.freeze(inspections);
}


/**
 * Enumerate and verify generations while holding the same cooperative lock
 * used by creation and retention. Fails fast when another rotation is active.
 */
export async function inspectSqliteBackupDirectoryConsistent(
  directoryPath: string,
  options: Pick<SqliteBackupGenerationOptions, "prefix"> = {}
): Promise<SqliteBackupDirectoryInspection> {
  if (typeof directoryPath !== "string" || !directoryPath.trim()) {
    throw new TypeError("directoryPath must be a non-empty path.");
  }
  const prefix = options.prefix ?? "shakeflake";
  if (!SAFE_PREFIX.test(prefix)) throw new TypeError("prefix must contain 1-64 filesystem-safe characters.");
  await mkdir(directoryPath, { recursive: true });
  const lockPath = join(resolve(directoryPath), "." + prefix + ".rotation.lock");
  return withSqliteFilesystemLock(lockPath, async () => Object.freeze({
    generations: await listSqliteBackupGenerationsUnlocked(directoryPath, { prefix }),
    temporaryFiles: await listSqliteBackupTemporaryFilesUnlocked(directoryPath, prefix)
  }));
}

export async function listSqliteBackupGenerationsConsistent(
  directoryPath: string,
  options: Pick<SqliteBackupGenerationOptions, "prefix"> = {}
): Promise<readonly SqliteBackupGenerationInspection[]> {
  return (await inspectSqliteBackupDirectoryConsistent(directoryPath, options)).generations;
}

/** Point-in-time, unlocked scan. Use the consistent variant for operational decisions. */
export async function listSqliteBackupGenerations(
  directoryPath: string,
  options: Pick<SqliteBackupGenerationOptions, "prefix"> = {}
): Promise<readonly SqliteBackupGenerationInspection[]> {
  return listSqliteBackupGenerationsUnlocked(directoryPath, options);
}
