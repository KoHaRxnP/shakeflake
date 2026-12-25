import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { link, mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backupSqliteDatabase, inspectSqliteBackupRestoreState, recoverSqliteBackupRestore, restoreSqliteBackup, rollbackSqliteBackup, SqliteRecoveryManager, verifySqliteBackup } from "../packages/audit-store/src/index.js";

const databases: DatabaseSync[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    try { database.close(); } catch { /* a test may already have closed it */ }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("SQLite backup path validation", () => {
  it("rejects rollback filenames whose UUID is not RFC 4122 version 4", () => {
    const targetPath = join(tmpdir(), "target.sqlite");
    const invalidVersion = join(tmpdir(), "target.sqlite.rollback-12345678-1234-1234-8234-123456789abc.sqlite");
    const invalidVariant = join(tmpdir(), "target.sqlite.rollback-12345678-1234-4234-7234-123456789abc.sqlite");

    expect(() => rollbackSqliteBackup(targetPath, invalidVersion))
      .toThrow("rollbackPath must identify an exact rollback file generated for this target.");
    expect(() => rollbackSqliteBackup(targetPath, invalidVariant))
      .toThrow("rollbackPath must identify an exact rollback file generated for this target.");
  });

  it("rejects using one path for both the database and its manifest", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-paths-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('source');");
    const backupPath = join(directory, "backup.sqlite");
    await backupSqliteDatabase(source, backupPath);

    await expect(verifySqliteBackup(backupPath, backupPath))
      .rejects.toThrow("The backup database and manifest must be distinct paths.");
  });

  it("rejects a restore manifest path that aliases the backup database", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-restore-paths-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('source');");
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    await backupSqliteDatabase(source, backupPath);

    await expect(restoreSqliteBackup(backupPath, targetPath, backupPath))
      .rejects.toThrow("The backup, manifest, and restore target must be distinct paths.");
  });
  it("rejects symlink aliases for both database and manifest inputs", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-symlinks-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('source');");
    const backupPath = join(directory, "backup.sqlite");
    await backupSqliteDatabase(source, backupPath);
    const databaseAlias = join(directory, "database-alias.sqlite");
    const manifestAlias = join(directory, "manifest-alias.json");

    try {
      await symlink(backupPath, databaseAlias);
      await symlink(backupPath + ".manifest.json", manifestAlias);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM"
        || (error as NodeJS.ErrnoException).code === "ENOTSUP") return;
      throw error;
    }

    await expect(verifySqliteBackup(databaseAlias, backupPath + ".manifest.json"))
      .rejects.toThrow("File changed during validation or is not a regular file.");
    await expect(verifySqliteBackup(backupPath, manifestAlias))
      .rejects.toThrow("SQLite backup manifest must be a regular, non-symlink file.");
  });

  it("pins restore targets to the resolved physical parent directory", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-restore-parent-link-"));
    directories.push(directory);
    const physicalDirectory = join(directory, "physical");
    const aliasDirectory = join(directory, "alias");
    await mkdir(physicalDirectory);
    try {
      await symlink(physicalDirectory, aliasDirectory, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM"
        || (error as NodeJS.ErrnoException).code === "ENOTSUP") return;
      throw error;
    }

    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('source');");
    const backupPath = join(directory, "backup.sqlite");
    const aliasedTargetPath = join(aliasDirectory, "target.sqlite");
    const physicalTargetPath = join(physicalDirectory, "target.sqlite");
    const previousTarget = new DatabaseSync(physicalTargetPath);
    databases.push(previousTarget);
    previousTarget.exec("CREATE TABLE previous (value TEXT); INSERT INTO previous VALUES ('before');");
    previousTarget.close();
    await backupSqliteDatabase(source, backupPath);

    const result = await restoreSqliteBackup(backupPath, aliasedTargetPath);

    expect(result.restoredPath).toBe(physicalTargetPath);
    expect(await readFile(physicalTargetPath)).toBeTruthy();
    expect(result.rollbackPath).not.toBeNull();
    const rollbackResult = await rollbackSqliteBackup(aliasedTargetPath, result.rollbackPath!);
    expect(rollbackResult.restoredPath).toBe(physicalTargetPath);
    expect(rollbackResult.rollbackPath).not.toBeNull();
    await expect(inspectSqliteBackupRestoreState(aliasedTargetPath)).resolves.toMatchObject({
      status: "none",
      targetPath: physicalTargetPath,
      journalPath: physicalTargetPath + ".restore-journal.json"
    });
    await expect(recoverSqliteBackupRestore(aliasedTargetPath)).resolves.toMatchObject({
      status: "nothing-to-recover",
      targetPath: physicalTargetPath
    });
    const manager = new SqliteRecoveryManager(directory);
    const snapshot = await manager.inspect(aliasedTargetPath);
    expect(snapshot.restore?.targetPath).toBe(physicalTargetPath);
    expect(snapshot.rollbackFiles?.every(file => file.path.startsWith(physicalDirectory))).toBe(true);
  });

  it("does not accept a hard-linked database as its manifest", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-hardlinks-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('source');");
    const backupPath = join(directory, "backup.sqlite");
    const hardLinkedManifest = join(directory, "backup.manifest-hardlink.json");
    await backupSqliteDatabase(source, backupPath);
    await link(backupPath, hardLinkedManifest);

    await expect(verifySqliteBackup(backupPath, hardLinkedManifest))
      .rejects.toThrow("backup database and backup manifest must refer to distinct files.");
  });

  it("rejects rollback-journal, WAL, and SHM sidecars before restore or rollback mutates the target", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-restore-sidecars-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('replacement');");
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    databases.push(target);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    target.close();
    await backupSqliteDatabase(source, backupPath);

    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const sidecarPath = targetPath + suffix;
      const originalBytes = await readFile(targetPath);
      await writeFile(sidecarPath, "preserve sidecar");

      await expect(restoreSqliteBackup(backupPath, targetPath))
        .rejects.toThrow("Restore target has SQLite sidecar files");
      expect(await readFile(targetPath)).toEqual(originalBytes);
      expect(await readFile(sidecarPath, "utf8")).toBe("preserve sidecar");
      await expect(inspectSqliteBackupRestoreState(targetPath)).resolves.toMatchObject({ status: "none" });
      await unlink(sidecarPath);
    }

    const restored = await restoreSqliteBackup(backupPath, targetPath);
    expect(restored.rollbackPath).not.toBeNull();
    for (const suffix of ["-wal", "-shm"]) {
      const sidecarPath = targetPath + suffix;
      const originalBytes = await readFile(targetPath);
      await writeFile(sidecarPath, "preserve sidecar");

      await expect(rollbackSqliteBackup(targetPath, restored.rollbackPath!))
        .rejects.toThrow("Restore target has SQLite sidecar files");
      expect(await readFile(targetPath)).toEqual(originalBytes);
      expect(await readFile(sidecarPath, "utf8")).toBe("preserve sidecar");
      await expect(inspectSqliteBackupRestoreState(targetPath)).resolves.toMatchObject({ status: "none" });
      await unlink(sidecarPath);
    }
  });

  it("treats dangling WAL and SHM symlinks as existing sidecars", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-restore-dangling-sidecars-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('replacement');");
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    databases.push(target);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    target.close();
    await backupSqliteDatabase(source, backupPath);
    const originalBytes = await readFile(targetPath);

    for (const suffix of ["-wal", "-shm"]) {
      const sidecarPath = targetPath + suffix;
      try {
        await symlink(join(directory, "missing-" + suffix.slice(1)), sidecarPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM"
          || (error as NodeJS.ErrnoException).code === "ENOTSUP") return;
        throw error;
      }

      await expect(restoreSqliteBackup(backupPath, targetPath))
        .rejects.toThrow("Restore target has SQLite sidecar files");
      expect(await readFile(targetPath)).toEqual(originalBytes);
      await expect(inspectSqliteBackupRestoreState(targetPath)).resolves.toMatchObject({ status: "none" });
      await unlink(sidecarPath);
    }
  });

  it("rejects a restore target hard-linked to the backup without changing either path", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-restore-hardlink-source-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('source');");
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    await backupSqliteDatabase(source, backupPath);
    await link(backupPath, targetPath);
    const sourceBytes = await readFile(backupPath);

    await expect(restoreSqliteBackup(backupPath, targetPath))
      .rejects.toThrow("backup database and restore target must refer to distinct files.");

    expect(await readFile(backupPath)).toEqual(sourceBytes);
    expect(await readFile(targetPath)).toEqual(sourceBytes);
  });

  it("rejects a rollback source hard-linked to its target without changing either path", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-rollback-hardlink-target-"));
    directories.push(directory);
    const targetPath = join(directory, "target.sqlite");
    const rollbackPath = join(directory, "target.sqlite.rollback-12345678-1234-4234-8234-123456789abc.sqlite");
    const target = new DatabaseSync(targetPath);
    databases.push(target);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('preserve');");
    target.close();
    await link(targetPath, rollbackPath);
    const originalBytes = await readFile(targetPath);

    await expect(rollbackSqliteBackup(targetPath, rollbackPath))
      .rejects.toThrow("backup database and restore target must refer to distinct files.");

    expect(await readFile(targetPath)).toEqual(originalBytes);
    expect(await readFile(rollbackPath)).toEqual(originalBytes);
  });

  it("rejects a restore target hard-linked to the backup manifest", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-restore-hardlink-manifest-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('source');");
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const manifestPath = backupPath + ".manifest.json";
    await backupSqliteDatabase(source, backupPath);
    await link(manifestPath, targetPath);
    const manifestBytes = await readFile(manifestPath);

    await expect(restoreSqliteBackup(backupPath, targetPath))
      .rejects.toThrow("backup manifest and restore target must refer to distinct files.");

    expect(await readFile(manifestPath)).toEqual(manifestBytes);
    expect(await readFile(targetPath)).toEqual(manifestBytes);
  });

});
