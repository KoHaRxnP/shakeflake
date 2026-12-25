import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { link, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backupSqliteDatabase, restoreSqliteBackup, verifySqliteBackup } from "../packages/audit-store/src/index.js";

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

    await expect(verifySqliteBackup(backupPath, hardLinkedManifest)).rejects.toThrow();
  });

});
