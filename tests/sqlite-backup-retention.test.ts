import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { copyFile, link, lstat, mkdtemp, readFile, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeObsoleteBackupGenerations } from "../packages/audit-store/src/sqlite-backup-rotation.js";
import {
  createSqliteBackupGeneration,
  SqliteBackupGenerationRemovalError,
  SqliteBackupGenerationRetentionError,
  listSqliteBackupGenerations,
  listSqliteBackupGenerationsConsistent,
  restoreSqliteBackup,
  rollbackSqliteBackup,
  withSqliteFilesystemLock
} from "../packages/audit-store/src/index.js";

describe("SQLite backup generation retention", () => {
  let directory: string | undefined;
  let database: DatabaseSync | undefined;

  afterEach(async () => {
    database?.close();
    database = undefined;
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function setup(): Promise<void> {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-backup-retention-"));
    database = new DatabaseSync(":memory:");
    database.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('durable');");
  }

  it("retains the newest verified generation and removes its database before its manifest", async () => {
    await setup();
    const first = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 5));
    const second = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 5));
    const third = await createSqliteBackupGeneration(database!, directory!, { prefix: "test", retain: 1 });

    expect(third.removedGenerations).toContain(first.generationId + ".sqlite");
    expect(third.removedGenerations).toContain(second.generationId + ".sqlite");

    const remaining = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(remaining.map(item => item.generationId)).toEqual([third.generationId]);
    const directoryEntries = await import("node:fs/promises").then(fs => fs.readdir(directory!));
    expect(directoryEntries.some(name => name.includes(".backup-") || name.includes(".tmp-"))).toBe(false);
    await expect(readFile(first.destinationPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(first.manifestPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(second.destinationPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(second.manifestPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(third.destinationPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(third.manifestPath)).resolves.toBeInstanceOf(Buffer);
  });

  it("keeps a published generation valid when same-inode staging aliases remain", async () => {
    await setup();
    const generation = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const databaseStagingAlias = join(
      directory!,
      "." + generation.generationId + ".sqlite.backup-12345678-1234-4234-8234-123456789abc.tmp"
    );
    const manifestStagingAlias = generation.manifestPath + ".tmp-12345678-1234-4234-8234-123456789abc";

    await link(generation.destinationPath, databaseStagingAlias);
    await link(generation.manifestPath, manifestStagingAlias);

    const remaining = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      generationId: generation.generationId,
      status: "verified",
      manifest: expect.objectContaining({ sha256: expect.any(String) })
    });
    await expect(readFile(databaseStagingAlias)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(manifestStagingAlias)).resolves.toBeInstanceOf(Buffer);
  });

  it("preserves invalid and unmanifested generation candidates during pruning", async () => {
    await setup();
    const first = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    await new Promise(resolveDelay => setTimeout(resolveDelay, 5));
    const second = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });

    const invalidPath = join(directory!, "test-20261220T123456789Z-00000000-0000-4000-8000-000000000000.sqlite");
    await writeFile(invalidPath, "not a sqlite database");
    const invalidManifest = invalidPath + ".manifest.json";
    await writeFile(invalidManifest, JSON.stringify({
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T12:34:56.789Z",
      pagesCopied: 1,
      sha256: "0".repeat(64)
    }));

    const unmanifestedPath = join(directory!, "test-20261220T123456789Z-00000000-0000-4000-8000-000000000002.sqlite");
    const orphanManifestPath = join(directory!, "test-20261220T123456789Z-00000000-0000-4000-8000-000000000003.sqlite.manifest.json");
    await writeFile(unmanifestedPath, "database published before manifest");
    await writeFile(orphanManifestPath, JSON.stringify({
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T12:34:56.789Z",
      pagesCopied: 1,
      sha256: "0".repeat(64)
    }));

    const third = await createSqliteBackupGeneration(database!, directory!, { prefix: "test", retain: 1 });
    expect(third.removedGenerations).toContain(first.generationId + ".sqlite");
    const remaining = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(remaining.map(item => item.generationId)).toContain(third.generationId);
    expect(remaining.map(item => item.generationId)).not.toContain(second.generationId);
    expect(remaining.find(item => item.generationId.endsWith("00000000-0000-4000-8000-000000000000"))?.status).toBe("invalid");
    expect(remaining.find(item => item.generationId.endsWith("00000000-0000-4000-8000-000000000002"))).toMatchObject({
      status: "invalid",
      manifest: null
    });
    expect(remaining.find(item => item.generationId.endsWith("00000000-0000-4000-8000-000000000003"))).toMatchObject({
      status: "invalid",
      destinationPath: join(directory!, "test-20261220T123456789Z-00000000-0000-4000-8000-000000000003.sqlite"),
      manifestPath: orphanManifestPath
    });
    await expect(readFile(invalidPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(invalidManifest)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(unmanifestedPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(orphanManifestPath)).resolves.toBeInstanceOf(Buffer);
  });

  it("preserves symlink entries that resemble backup generations", async () => {
    await setup();
    const first = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const aliasPath = join(
      directory!,
      "test-20261220T123456789Z-00000000-0000-4000-8000-000000000001.sqlite"
    );
    await symlink(first.destinationPath, aliasPath);
    await symlink(first.manifestPath, aliasPath + ".manifest.json");

    const second = await createSqliteBackupGeneration(database!, directory!, {
      prefix: "test",
      retain: 1
    });

    expect(second.removedGenerations).toContain(first.generationId + ".sqlite");
    expect((await lstat(aliasPath)).isSymbolicLink()).toBe(true);
    expect((await lstat(aliasPath + ".manifest.json")).isSymbolicLink()).toBe(true);
    const remaining = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(remaining.some(item => item.generationId.endsWith("00000000-0000-4000-8000-000000000001"))).toBe(false);
  });

  it("exposes deletion failure stage and the underlying filesystem error", () => {
    const cause = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const databaseFailure = new SqliteBackupGenerationRemovalError(
      "test-generation", "database", false, cause
    );
    expect(databaseFailure).toMatchObject({
      name: "SqliteBackupGenerationRemovalError",
      generationId: "test-generation",
      failedStage: "database",
      databaseRemoved: false,
      manifestRemoved: false,
      cause
    });

    const manifestFailure = new SqliteBackupGenerationRemovalError(
      "test-generation", "manifest", true, cause
    );
    expect(manifestFailure).toMatchObject({
      generationId: "test-generation",
      failedStage: "manifest",
      databaseRemoved: true,
      manifestRemoved: false,
      cause
    });
  });

  it("retains completed removals on a partially failed retention pass", () => {
    const failure = new SqliteBackupGenerationRemovalError(
      "test-generation", "manifest", true, Object.assign(new Error("permission denied"), { code: "EACCES" })
    );
    const error = new SqliteBackupGenerationRetentionError(
      [failure],
      ["older-generation.sqlite"]
    );

    expect(error).toBeInstanceOf(AggregateError);
    expect(error.name).toBe("SqliteBackupGenerationRetentionError");
    expect(error.errors).toEqual([failure]);
    expect(error.removedGenerations).toEqual(["older-generation.sqlite"]);
    expect(Object.isFrozen(error.removedGenerations)).toBe(true);
  });

  it("preserves a backup generation whose contents changed after verification", async () => {
    await setup();
    const databasePath = join(directory!, "older.sqlite");
    const manifestPath = databasePath + ".manifest.json";
    await writeFile(databasePath, "verified database bytes");
    await writeFile(manifestPath, "verified manifest bytes");
    const stableTime = new Date("2026-01-01T00:00:00.000Z");
    await utimes(databasePath, stableTime, stableTime);
    const databaseInfo = await lstat(databasePath, { bigint: true });
    const manifestInfo = await lstat(manifestPath, { bigint: true });
    const candidate = {
      name: "older.sqlite",
      path: databasePath,
      databaseIdentity: { dev: databaseInfo.dev, ino: databaseInfo.ino, mtimeNs: databaseInfo.mtimeNs, ctimeNs: databaseInfo.ctimeNs },
      manifestIdentity: { dev: manifestInfo.dev, ino: manifestInfo.ino, mtimeNs: manifestInfo.mtimeNs, ctimeNs: manifestInfo.ctimeNs }
    };

    await writeFile(databasePath, "modified database bytes with same inode");
    await utimes(databasePath, stableTime, stableTime);

    await expect(removeObsoleteBackupGenerations([candidate])).rejects.toMatchObject({
      name: "SqliteBackupGenerationRetentionError",
      errors: [expect.objectContaining({
        failedStage: "database",
        databaseRemoved: false
      })]
    });
    await expect(readFile(databasePath, "utf8")).resolves.toBe("modified database bytes with same inode");
    await expect(readFile(manifestPath, "utf8")).resolves.toBe("verified manifest bytes");
  });

  it("preserves both files when the manifest changed before retention starts", async () => {
    await setup();
    const databasePath = join(directory!, "older.sqlite");
    const manifestPath = databasePath + ".manifest.json";
    await writeFile(databasePath, "verified database bytes");
    await writeFile(manifestPath, "verified manifest bytes");
    const stableTime = new Date("2026-01-01T00:00:00.000Z");
    await utimes(databasePath, stableTime, stableTime);
    await utimes(manifestPath, stableTime, stableTime);
    const databaseInfo = await lstat(databasePath, { bigint: true });
    const manifestInfo = await lstat(manifestPath, { bigint: true });
    const candidate = {
      name: "older.sqlite",
      path: databasePath,
      databaseIdentity: { dev: databaseInfo.dev, ino: databaseInfo.ino, mtimeNs: databaseInfo.mtimeNs, ctimeNs: databaseInfo.ctimeNs },
      manifestIdentity: { dev: manifestInfo.dev, ino: manifestInfo.ino, mtimeNs: manifestInfo.mtimeNs, ctimeNs: manifestInfo.ctimeNs }
    };

    await writeFile(manifestPath, "modified manifest bytes with same inode");
    await utimes(manifestPath, stableTime, stableTime);

    await expect(removeObsoleteBackupGenerations([candidate])).rejects.toMatchObject({
      name: "SqliteBackupGenerationRetentionError",
      errors: [expect.objectContaining({
        failedStage: "manifest",
        databaseRemoved: false
      })]
    });
    await expect(readFile(databasePath, "utf8")).resolves.toBe("verified database bytes");
    await expect(readFile(manifestPath, "utf8")).resolves.toBe("modified manifest bytes with same inode");
  });

  it("reports a changed manifest after database deletion as partial retention", async () => {
    await setup();
    const generation = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const databasePath = generation.destinationPath;
    const manifestPath = generation.manifestPath;
    const stableTime = new Date("2026-01-01T00:00:00.000Z");
    await utimes(databasePath, stableTime, stableTime);
    await utimes(manifestPath, stableTime, stableTime);
    const databaseInfo = await lstat(databasePath, { bigint: true });
    const manifestInfo = await lstat(manifestPath, { bigint: true });
    const candidate = {
      name: databasePath.split(/[\\/]/).pop()!,
      path: databasePath,
      databaseIdentity: { dev: databaseInfo.dev, ino: databaseInfo.ino, mtimeNs: databaseInfo.mtimeNs, ctimeNs: databaseInfo.ctimeNs },
      manifestIdentity: { dev: manifestInfo.dev, ino: manifestInfo.ino, mtimeNs: manifestInfo.mtimeNs, ctimeNs: manifestInfo.ctimeNs }
    };
    const unlinkDatabaseThenMutateManifest = async (path: string): Promise<void> => {
      await unlink(path);
      await writeFile(manifestPath, "changed manifest after database deletion");
      await utimes(manifestPath, stableTime, stableTime);
    };

    await expect(removeObsoleteBackupGenerations([candidate], unlinkDatabaseThenMutateManifest)).rejects.toMatchObject({
      name: "SqliteBackupGenerationRetentionError",
      removedGenerations: [],
      errors: [expect.objectContaining({
        failedStage: "manifest",
        databaseRemoved: true
      })]
    });
    await expect(readFile(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(manifestPath, "utf8")).resolves.toBe("changed manifest after database deletion");

    const inventory = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(inventory).toContainEqual(expect.objectContaining({
      generationId: generation.generationId,
      status: "invalid",
      manifest: null,
      error: "Backup database file is missing; orphan manifest preserved for operator inspection."
    }));

    const next = await createSqliteBackupGeneration(database!, directory!, { prefix: "test", retain: 1 });
    expect(next.removedGenerations).toEqual([]);
    await expect(readFile(manifestPath, "utf8")).resolves.toBe("changed manifest after database deletion");
    const retriedInventory = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(retriedInventory).toContainEqual(expect.objectContaining({
      generationId: generation.generationId,
      status: "invalid",
      error: "Backup database file is missing; orphan manifest preserved for operator inspection."
    }));
  });

  it("reports real partial filesystem progress when a later manifest deletion fails", async () => {
    await setup();
    const names = ["older-one.sqlite", "older-two.sqlite", "older-three.sqlite"];
    const candidates = [];
    for (const name of names) {
      const databasePath = join(directory!, name);
      const manifestPath = databasePath + ".manifest.json";
      await writeFile(databasePath, "database");
      await writeFile(manifestPath, "manifest");
      const databaseInfo = await lstat(databasePath, { bigint: true });
      const manifestInfo = await lstat(manifestPath, { bigint: true });
      candidates.push({
        name,
        path: databasePath,
        databaseIdentity: { dev: databaseInfo.dev, ino: databaseInfo.ino, mtimeNs: databaseInfo.mtimeNs, ctimeNs: databaseInfo.ctimeNs },
        manifestIdentity: { dev: manifestInfo.dev, ino: manifestInfo.ino, mtimeNs: manifestInfo.mtimeNs, ctimeNs: manifestInfo.ctimeNs }
      });
    }
    const failedManifest = candidates[1]!.path + ".manifest.json";
    const failedDatabase = candidates[2]!.path;
    const injectedUnlink = async (path: string): Promise<void> => {
      if (path === failedManifest || path === failedDatabase) {
        throw Object.assign(new Error("simulated unlink failure"), { code: "EACCES" });
      }
      await unlink(path);
    };

    let caught: unknown;
    try {
      await removeObsoleteBackupGenerations(candidates, injectedUnlink);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SqliteBackupGenerationRetentionError);
    const retentionError = caught as SqliteBackupGenerationRetentionError;
    expect(retentionError.removedGenerations).toEqual(["older-one.sqlite"]);
    expect(retentionError.errors).toHaveLength(2);
    expect(retentionError.errors[0]).toMatchObject({
      generationId: "older-two",
      failedStage: "manifest",
      databaseRemoved: true
    });
    expect(retentionError.errors[1]).toMatchObject({
      generationId: "older-three",
      failedStage: "database",
      databaseRemoved: false
    });

    await expect(readFile(candidates[0]!.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(candidates[0]!.path + ".manifest.json")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(candidates[1]!.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(candidates[1]!.path + ".manifest.json")).resolves.toEqual(Buffer.from("manifest"));
    await expect(readFile(candidates[2]!.path)).resolves.toEqual(Buffer.from("database"));
    await expect(readFile(candidates[2]!.path + ".manifest.json")).resolves.toEqual(Buffer.from("manifest"));
  });

  it("reports and preserves an orphan manifest left by interrupted deletion", async () => {
    await setup();
    const generation = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const { unlink } = await import("node:fs/promises");
    await unlink(generation.destinationPath);

    const inventory = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(inventory).toHaveLength(1);
    expect(inventory[0]).toMatchObject({
      generationId: generation.generationId,
      destinationPath: generation.destinationPath,
      manifestPath: generation.manifestPath,
      status: "invalid",
      manifest: null,
      sizeBytes: null,
      error: "Backup database file is missing; orphan manifest preserved for operator inspection."
    });
    await expect(readFile(generation.manifestPath)).resolves.toBeInstanceOf(Buffer);

    const next = await createSqliteBackupGeneration(database!, directory!, { prefix: "test", retain: 1 });
    expect(next.removedGenerations).not.toContain(generation.generationId + ".sqlite");
    expect(next.removedGenerations).toEqual([]);
    await expect(readFile(generation.destinationPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(generation.manifestPath)).resolves.toBeInstanceOf(Buffer);
    const retriedInventory = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(retriedInventory.find(item => item.generationId === generation.generationId)).toMatchObject({
      status: "invalid",
      manifest: null,
      error: "Backup database file is missing; orphan manifest preserved for operator inspection."
    });
  });

  it("does not prune any generation when retention is omitted", async () => {
    await setup();
    const first = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const second = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    expect(first.removedGenerations).toEqual([]);
    expect(second.removedGenerations).toEqual([]);
    const remaining = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(remaining).toHaveLength(2);
    expect(remaining.every(item => item.status === "verified")).toBe(true);
  });

  it("preserves a generation that has a pending restore journal even when no operation lock is held", async () => {
    await setup();
    const first = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const journalPath = first.destinationPath + ".restore-journal.json";
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory!, "."
      + first.generationId + ".sqlite.restore-" + token + ".tmp");
    const rollbackPath = first.destinationPath + ".rollback-" + token + ".sqlite";
    const manifest = JSON.parse(await readFile(first.manifestPath, "utf8"));
    await writeFile(stagedPath, "staged replacement");
    await writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath: first.destinationPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "prepared",
      manifest
    }) + "\n");

    let retentionFailure: unknown;
    try {
      await createSqliteBackupGeneration(database!, directory!, {
        prefix: "test",
        retain: 1
      });
    } catch (error) {
      retentionFailure = error;
    }
    expect(retentionFailure).toBeInstanceOf(SqliteBackupGenerationRetentionError);
    const retentionError = retentionFailure as SqliteBackupGenerationRetentionError;
    expect(retentionError.errors).toHaveLength(1);
    expect(retentionError.errors[0]).toMatchObject({
      name: "SqliteBackupGenerationRemovalError",
      generationId: first.generationId,
      failedStage: "database",
      databaseRemoved: false
    });
    await expect(readFile(first.destinationPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(first.manifestPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(journalPath, "utf8")).resolves.toContain("shakeflake-sqlite-restore-journal");

    await unlink(journalPath);
    const retried = await createSqliteBackupGeneration(database!, directory!, {
      prefix: "test",
      retain: 1
    });
    expect(retried.removedGenerations).toContain(first.generationId + ".sqlite");
    await expect(readFile(first.destinationPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not prune an installed generation while its restore journal remains", async () => {
    await setup();
    const first = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const token = "22345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory!, "."
      + first.generationId + ".sqlite.restore-" + token + ".tmp");
    const rollbackPath = first.destinationPath + ".rollback-" + token + ".sqlite";
    const journalPath = first.destinationPath + ".restore-journal.json";
    const manifest = JSON.parse(await readFile(first.manifestPath, "utf8"));
    // Model the installed phase: the target matches the verified backup,
    // the previous database is retained separately, and staging was renamed.
    await copyFile(first.destinationPath, rollbackPath);
    await writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath: first.destinationPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "installed",
      manifest
    }) + "\n");

    let retentionFailure: unknown;
    try {
      await createSqliteBackupGeneration(database!, directory!, {
        prefix: "test",
        retain: 1
      });
    } catch (error) {
      retentionFailure = error;
    }
    expect(retentionFailure).toBeInstanceOf(SqliteBackupGenerationRetentionError);
    const retentionError = retentionFailure as SqliteBackupGenerationRetentionError;
    expect(retentionError.errors[0]).toMatchObject({
      name: "SqliteBackupGenerationRemovalError",
      generationId: first.generationId,
      failedStage: "database",
      databaseRemoved: false
    });
    await expect(readFile(first.destinationPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(first.manifestPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(rollbackPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(journalPath, "utf8")).resolves.toContain('"phase":"installed"');
  });

  it("does not mistake a previous-moved rollback candidate for a generation", async () => {
    await setup();
    const first = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const token = "32345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory!, "."
      + first.generationId + ".sqlite.restore-" + token + ".tmp");
    const rollbackPath = first.destinationPath + ".rollback-" + token + ".sqlite";
    const journalPath = first.destinationPath + ".restore-journal.json";
    const manifest = JSON.parse(await readFile(first.manifestPath, "utf8"));
    await rename(first.destinationPath, rollbackPath);
    await writeFile(stagedPath, "staged replacement");
    await writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath: first.destinationPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const next = await createSqliteBackupGeneration(database!, directory!, {
      prefix: "test",
      retain: 1
    });
    expect(next.removedGenerations).toEqual([]);
    await expect(readFile(rollbackPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(journalPath, "utf8")).resolves.toContain('"phase":"previous-moved"');
    await expect(readFile(stagedPath, "utf8")).resolves.toBe("staged replacement");
  });

  it("does not prune a generation while its target operation lock is held", async () => {
    await setup();
    const first = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const targetLockPath = first.destinationPath + ".shakeflake-operation.lock";
    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>(resolveReady => { acquired = resolveReady; });
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });
    const targetOperation = withSqliteFilesystemLock(targetLockPath, async () => {
      acquired();
      await gate;
    });

    try {
      await ready;
      await expect(createSqliteBackupGeneration(database!, directory!, {
        prefix: "test",
        retain: 1
      })).rejects.toMatchObject({
        name: "SqliteBackupGenerationRetentionError",
        errors: [expect.objectContaining({
          name: "SqliteBackupGenerationRemovalError",
          failedStage: "database",
          databaseRemoved: false
        })]
      });
      await expect(readFile(first.destinationPath)).resolves.toBeInstanceOf(Buffer);
      await expect(readFile(first.manifestPath)).resolves.toBeInstanceOf(Buffer);
    } finally {
      release();
      await targetOperation;
    }

    const retried = await createSqliteBackupGeneration(database!, directory!, {
      prefix: "test",
      retain: 1
    });
    expect(retried.removedGenerations).toContain(first.generationId + ".sqlite");
    await expect(readFile(first.destinationPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("provides a consistent listing only when the rotation lock is available", async () => {
    await setup();
    await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const lockPath = join(directory!, ".test.rotation.lock");
    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>(resolveReady => { acquired = resolveReady; });
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });
    const rotation = withSqliteFilesystemLock(lockPath, async () => {
      acquired();
      await gate;
    });
    try {
      await ready;
      await expect(listSqliteBackupGenerationsConsistent(directory!, { prefix: "test" }))
        .rejects.toThrow(/conflicting Shakeflake filesystem operation lock/);
      // The explicitly unlocked API remains available for best-effort diagnostics.
      await expect(listSqliteBackupGenerations(directory!, { prefix: "test" }))
        .resolves.toHaveLength(1);
    } finally {
      release();
      await rotation;
    }
    await expect(listSqliteBackupGenerationsConsistent(directory!, { prefix: "test" }))
      .resolves.toHaveLength(1);
  });


  it("never prunes the generation created by the current rotation when the clock moves backwards", async () => {
    await setup();
    const earlier = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const manifest = JSON.parse(await readFile(earlier.manifestPath, "utf8")) as { createdAt: string };
    manifest.createdAt = "2099-01-01T00:00:00.000Z";
    await writeFile(earlier.manifestPath, JSON.stringify(manifest) + "\n");

    const current = await createSqliteBackupGeneration(database!, directory!, { prefix: "test", retain: 1 });
    expect(current.removedGenerations).toContain(earlier.generationId + ".sqlite");
    await expect(readFile(current.destinationPath)).resolves.toBeInstanceOf(Buffer);
    await expect(readFile(current.manifestPath)).resolves.toBeInstanceOf(Buffer);
    const remaining = await listSqliteBackupGenerations(directory!, { prefix: "test" });
    expect(remaining.filter(item => item.status === "verified").map(item => item.generationId))
      .toEqual([current.generationId]);
  });


  it("preserves a retained rollback database when generation retention prunes older backups", async () => {
    await setup();
    const generation = await createSqliteBackupGeneration(database!, directory!, { prefix: "test" });
    const targetPath = join(directory!, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('before-restore');");
    target.close();

    const restored = await restoreSqliteBackup(generation.destinationPath, targetPath, generation.manifestPath);
    const rollbackPath = restored.rollbackPath!;
    expect(rollbackPath).toMatch(/target\.sqlite\.rollback-[0-9a-f-]{36}\.sqlite$/);
    await expect(readFile(rollbackPath)).resolves.toBeInstanceOf(Buffer);

    const nextGeneration = await createSqliteBackupGeneration(database!, directory!, {
      prefix: "test",
      retain: 1
    });
    expect(nextGeneration.removedGenerations).toContain(generation.generationId + ".sqlite");
    await expect(readFile(rollbackPath)).resolves.toBeInstanceOf(Buffer);

    await expect(rollbackSqliteBackup(targetPath, rollbackPath)).resolves.toMatchObject({
      restoredPath: targetPath,
      integrity: "ok"
    });
    const rolledBack = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(rolledBack.prepare("SELECT value FROM sample").get()).toEqual({ value: "before-restore" });
    } finally {
      rolledBack.close();
    }
    await expect(readFile(rollbackPath)).resolves.toBeInstanceOf(Buffer);
  });

});
