import {
  inspectSqliteBackupRestoreState,
  recoverSqliteBackupRestore,
  restoreSqliteBackup,
  rollbackSqliteBackup,
  type SqliteBackupRestoreRecoveryResult,
  type SqliteBackupRestoreResult,
  type SqliteBackupRestoreState,
  listSqliteRollbackFiles,
  type SqliteRollbackFileInspection
} from "./sqlite-backup.js";
import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  inspectSqliteFilesystemLock,
  withSqliteFilesystemLock,
  type SqliteFilesystemLockInspection
} from "./filesystem-lock.js";
import {
  inspectSqliteBackupDirectoryConsistent,
  listSqliteBackupGenerations,
  type SqliteBackupGenerationInspection,
  type SqliteBackupTemporaryFileInspection
} from "./sqlite-backup-rotation.js";


async function resolveEntryPath(path: string): Promise<string> {
  const absolute = resolve(path);
  return join(await realpath(dirname(absolute)), basename(absolute));
}

export interface SqliteRecoveryManagerOptions {
  readonly prefix?: string;
}

export interface SqliteRecoverySnapshot {
  readonly directoryPath: string;
  readonly prefix: string;
  /** Completion time for this inspection; component reads are not an atomic snapshot. */
  readonly inspectedAt: string;
  readonly observation: Readonly<{
    readonly consistency: "component-wise-point-in-time";
    readonly generationInventory: "rotation-lock-consistent";
    readonly crossComponentAtomicity: false;
  }>;
  readonly generations: readonly SqliteBackupGenerationInspection[];
  /** Read-only inventory of recognized backup staging files; entries are never cleaned up by inspection. */
  readonly temporaryFiles: readonly SqliteBackupTemporaryFileInspection[];
  readonly restore: SqliteBackupRestoreState | null;
  /** Read-only SQLite integrity inventory for retained rollback databases. */
  readonly rollbackFiles: readonly SqliteRollbackFileInspection[] | null;
  /** Point-in-time lock metadata; valid does not imply stale or active. */
  readonly locks: Readonly<{
    readonly rotation: SqliteFilesystemLockInspection;
    readonly target: SqliteFilesystemLockInspection | null;
  }>;
}

/**
 * Read-only inventory plus explicit restore/recovery operations.
 * Inspection never repairs journals or mutates backup generations.
 * Mutating operations use cooperative filesystem locks; stale locks require operator recovery.
 */
export class SqliteRecoveryManager {
  readonly #directoryPath: string;
  readonly #prefix: string;

  constructor(directoryPath: string, options: SqliteRecoveryManagerOptions = {}) {
    if (typeof directoryPath !== "string" || !directoryPath.trim()) {
      throw new TypeError("directoryPath must be a non-empty path.");
    }
    const prefix = options.prefix ?? "shakeflake";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(prefix)) {
      throw new TypeError("prefix must contain 1-64 filesystem-safe characters.");
    }
    this.#directoryPath = directoryPath;
    this.#prefix = prefix;
  }

  async inspect(targetPath?: string): Promise<SqliteRecoverySnapshot> {
    if (targetPath !== undefined && (typeof targetPath !== "string" || !targetPath.trim())) {
      throw new TypeError("targetPath must be a non-empty path when supplied.");
    }
    const rotationLockPath = join(resolve(this.#directoryPath), "." + this.#prefix + ".rotation.lock");
    const resolvedTargetPath = targetPath === undefined ? null : await resolveEntryPath(targetPath);
    const targetLockPath = resolvedTargetPath === null
      ? null
      : resolvedTargetPath + ".shakeflake-operation.lock";
    const [backupDirectory, restore, rollbackFiles, rotationLock, targetLock] = await Promise.all([
      inspectSqliteBackupDirectoryConsistent(this.#directoryPath, { prefix: this.#prefix }),
      resolvedTargetPath === null ? Promise.resolve(null) : inspectSqliteBackupRestoreState(resolvedTargetPath),
      resolvedTargetPath === null ? Promise.resolve(null) : listSqliteRollbackFiles(resolvedTargetPath),
      inspectSqliteFilesystemLock(rotationLockPath),
      targetLockPath === null ? Promise.resolve(null) : inspectSqliteFilesystemLock(targetLockPath)
    ]);
    return Object.freeze({
      directoryPath: this.#directoryPath,
      prefix: this.#prefix,
      inspectedAt: new Date().toISOString(),
      observation: Object.freeze({
        consistency: "component-wise-point-in-time" as const,
        generationInventory: "rotation-lock-consistent" as const,
        crossComponentAtomicity: false as const
      }),
      generations: backupDirectory.generations,
      temporaryFiles: backupDirectory.temporaryFiles,
      restore,
      rollbackFiles,
      locks: Object.freeze({ rotation: rotationLock, target: targetLock })
    });
  }

  async restoreGeneration(
    generationId: string,
    targetPath: string
  ): Promise<SqliteBackupRestoreResult> {
    if (typeof generationId !== "string" || !generationId.trim()) {
      throw new TypeError("generationId must be a non-empty exact generation ID.");
    }
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      throw new TypeError("targetPath must be a non-empty path.");
    }
    await mkdir(this.#directoryPath, { recursive: true });
    const rotationLock = join(resolve(this.#directoryPath), "." + this.#prefix + ".rotation.lock");
    return withSqliteFilesystemLock(rotationLock, async () => {
      const generations = await listSqliteBackupGenerations(this.#directoryPath, { prefix: this.#prefix });
      const generation = generations.find(candidate => candidate.generationId === generationId);
      if (!generation) throw new Error("The requested backup generation does not exist in this manager scope.");
      if (generation.status !== "verified") {
        throw new Error("The requested backup generation is not verified and cannot be restored.");
      }
      return restoreSqliteBackup(
        generation.destinationPath,
        targetPath,
        generation.manifestPath
      );
    });
  }

  /** Explicitly restore one exact retained rollback file; both current and source states remain recoverable. */
  rollback(targetPath: string, rollbackPath: string): Promise<SqliteBackupRestoreResult> {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      throw new TypeError("targetPath must be a non-empty path.");
    }
    if (typeof rollbackPath !== "string" || !rollbackPath.trim()) {
      throw new TypeError("rollbackPath must be a non-empty exact path.");
    }
    return rollbackSqliteBackup(targetPath, rollbackPath);
  }

  /** Explicitly reconcile a target's interrupted restore; inspect() never does this. */
  recover(targetPath: string): Promise<SqliteBackupRestoreRecoveryResult> {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      throw new TypeError("targetPath must be a non-empty path.");
    }
    return recoverSqliteBackupRestore(targetPath);
  }
}
