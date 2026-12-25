import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", { spy: true });
import * as fsPromises from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SqliteRecoveryManager,
  backupSqliteDatabase,
  recoverSqliteBackupRestore
} from "../packages/audit-store/src/index.js";

describe("SQLite backup directory-sync failures", () => {
  let directory: string | undefined;
  let source: DatabaseSync | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    source?.close();
    source = undefined;
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function setup(): Promise<{ databasePath: string; manifestPath: string }> {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-backup-sync-"));
    source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('sync-failure');");
    return {
      databasePath: join(directory, "test-20261224T123456789Z-00000000-0000-4000-8000-000000000010.sqlite"),
      manifestPath: join(directory, "test-20261224T123456789Z-00000000-0000-4000-8000-000000000010.sqlite.manifest.json")
    };
  }

  function failDirectorySyncOnCall(failureCall: number): void {
    const originalOpen = fsPromises.open;
    let directorySyncCalls = 0;
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] === directory && args[1] === "r") {
        directorySyncCalls++;
        if (directorySyncCalls === failureCall) {
          vi.spyOn(handle, "sync").mockRejectedValue(
            Object.assign(new Error("injected directory sync failure"), { code: "EIO" })
          );
        }
      }
      return handle;
    });
  }

  function failFileSyncOnCall(failureCall: number): void {
    const originalOpen = fsPromises.open;
    let fileSyncCalls = 0;
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[1] === "r+") {
        fileSyncCalls++;
        if (fileSyncCalls === failureCall) {
          vi.spyOn(handle, "sync").mockRejectedValue(
            Object.assign(new Error("injected file sync failure"), { code: "EIO" })
          );
        }
      }
      return handle;
    });
  }

  it("cleans database staging when syncing the completed database fails before publication", async () => {
    const { databasePath, manifestPath } = await setup();
    failFileSyncOnCall(1);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toThrow("injected file sync failure");

    await expect(fsPromises.access(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fsPromises.access(manifestPath)).rejects.toMatchObject({ code: "ENOENT" });
    const snapshot = await new SqliteRecoveryManager(directory!, { prefix: "test" }).inspect();
    expect(snapshot.generations).toHaveLength(0);
    expect(snapshot.temporaryFiles).toHaveLength(0);
  });

  it("preserves only the unmanifested database when syncing its manifest fails", async () => {
    const { databasePath, manifestPath } = await setup();
    failFileSyncOnCall(2);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toThrow("injected file sync failure");

    await expect(fsPromises.readFile(databasePath)).resolves.toBeInstanceOf(Buffer);
    await expect(fsPromises.access(manifestPath)).rejects.toMatchObject({ code: "ENOENT" });
    const snapshot = await new SqliteRecoveryManager(directory!, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      destinationPath: databasePath,
      status: "invalid",
      manifest: null
    }));
    expect(snapshot.temporaryFiles).toHaveLength(0);
  });

  it("preserves the published database as an unmanifested candidate when database directory sync fails", async () => {
    const { databasePath, manifestPath } = await setup();
    failDirectorySyncOnCall(1);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toThrow("injected directory sync failure");

    await expect(fsPromises.readFile(databasePath)).resolves.toBeInstanceOf(Buffer);
    await expect(fsPromises.access(manifestPath)).rejects.toMatchObject({ code: "ENOENT" });

    const snapshot = await new SqliteRecoveryManager(directory!, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      destinationPath: databasePath,
      status: "invalid",
      manifest: null
    }));
    expect(snapshot.temporaryFiles).toHaveLength(0);
  });

  it("preserves a verified published database and manifest when manifest directory sync fails", async () => {
    const { databasePath, manifestPath } = await setup();
    failDirectorySyncOnCall(2);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toThrow("injected directory sync failure");

    const manifest = await fsPromises.readFile(manifestPath, "utf8");
    expect(JSON.parse(manifest)).toMatchObject({
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    await expect(fsPromises.readFile(databasePath)).resolves.toBeInstanceOf(Buffer);

    const snapshot = await new SqliteRecoveryManager(directory!, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      destinationPath: databasePath,
      status: "verified",
      manifest: expect.objectContaining({ format: "shakeflake-sqlite-backup" }),
      error: null
    }));
    expect(snapshot.temporaryFiles).toHaveLength(0);
  });

  it("refuses to retry over an unmanifested database left by a directory-sync failure", async () => {
    const { databasePath, manifestPath } = await setup();
    failDirectorySyncOnCall(1);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toThrow("injected directory sync failure");
    const publishedDatabase = await fsPromises.readFile(databasePath);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toMatchObject({ code: "EEXIST" });

    await expect(fsPromises.readFile(databasePath)).resolves.toEqual(publishedDatabase);
    await expect(fsPromises.access(manifestPath)).rejects.toMatchObject({ code: "ENOENT" });
    const snapshot = await new SqliteRecoveryManager(directory!, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      destinationPath: databasePath, status: "invalid", manifest: null
    }));
  });

  it("refuses to retry over a verified generation left by the manifest directory-sync failure", async () => {
    const { databasePath, manifestPath } = await setup();
    failDirectorySyncOnCall(2);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toThrow("injected directory sync failure");
    const publishedDatabase = await fsPromises.readFile(databasePath);
    const publishedManifest = await fsPromises.readFile(manifestPath);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toMatchObject({ code: "EEXIST" });

    await expect(fsPromises.readFile(databasePath)).resolves.toEqual(publishedDatabase);
    await expect(fsPromises.readFile(manifestPath)).resolves.toEqual(publishedManifest);
    const snapshot = await new SqliteRecoveryManager(directory!, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      destinationPath: databasePath, status: "verified", error: null
    }));
  });

  it("does not report a corrupt retained rollback as an available rollback after completion", async () => {
    const { databasePath, manifestPath } = await setup();
    const targetPath = join(directory!, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory!, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";

    await backupSqliteDatabase(source!, databasePath, manifestPath);
    await fsPromises.copyFile(databasePath, targetPath);
    await fsPromises.writeFile(rollbackPath, "corrupt rollback candidate");
    const manifest = JSON.parse(await fsPromises.readFile(manifestPath, "utf8"));
    await fsPromises.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "installed",
      manifest
    }));

    const result = await recoverSqliteBackupRestore(targetPath);
    expect(result).toMatchObject({
      status: "completed",
      rollbackPath: null,
      reason: "The installed target is valid, but the retained rollback candidate failed file or SQLite integrity validation and was preserved for manual inspection."
    });
    await expect(fsPromises.readFile(rollbackPath, "utf8")).resolves.toBe("corrupt rollback candidate");
    await expect(fsPromises.access(journalPath)).rejects.toMatchObject({ code: "ENOENT" });
    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "sync-failure" });
    } finally {
      installed.close();
    }
  });


  it("completes a valid install while preserving a non-regular rollback entry", async () => {
    const { databasePath, manifestPath } = await setup();
    const targetPath = join(directory!, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory!, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";

    await backupSqliteDatabase(source!, databasePath, manifestPath);
    await fsPromises.copyFile(databasePath, targetPath);
    await fsPromises.mkdir(rollbackPath);
    const manifest = JSON.parse(await fsPromises.readFile(manifestPath, "utf8"));
    await fsPromises.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "installed",
      manifest
    }));

    const result = await recoverSqliteBackupRestore(targetPath);
    expect(result).toMatchObject({
      status: "completed",
      rollbackPath: null,
      reason: "The installed target is valid, but the retained rollback candidate failed file or SQLite integrity validation and was preserved for manual inspection."
    });
    await expect(fsPromises.stat(rollbackPath)).resolves.toMatchObject({ isDirectory: expect.any(Function) });
    await expect(fsPromises.access(journalPath)).rejects.toMatchObject({ code: "ENOENT" });
  });


  it("preserves a pre-existing database destination and cleans staging on collision", async () => {
    const { databasePath, manifestPath } = await setup();
    const original = Buffer.from("operator-owned destination");
    await fsPromises.writeFile(databasePath, original);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toMatchObject({ code: "EEXIST" });

    await expect(fsPromises.readFile(databasePath)).resolves.toEqual(original);
    await expect(fsPromises.access(manifestPath)).rejects.toMatchObject({ code: "ENOENT" });
    const snapshot = await new SqliteRecoveryManager(directory!, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      destinationPath: databasePath,
      status: "invalid",
      manifest: null
    }));
    expect(snapshot.temporaryFiles).toHaveLength(0);
  });

  it("preserves a pre-existing manifest and leaves the newly published database unmanifested", async () => {
    const { databasePath, manifestPath } = await setup();
    const originalManifest = Buffer.from("operator-owned manifest");
    await fsPromises.writeFile(manifestPath, originalManifest);

    await expect(backupSqliteDatabase(source!, databasePath, manifestPath))
      .rejects.toMatchObject({ code: "EEXIST" });

    await expect(fsPromises.readFile(manifestPath)).resolves.toEqual(originalManifest);
    await expect(fsPromises.readFile(databasePath)).resolves.toBeInstanceOf(Buffer);
    const snapshot = await new SqliteRecoveryManager(directory!, { prefix: "test" }).inspect();
    expect(snapshot.generations).toContainEqual(expect.objectContaining({
      destinationPath: databasePath,
      status: "invalid",
      manifest: null
    }));
    expect(snapshot.temporaryFiles).toHaveLength(0);
  });

});
