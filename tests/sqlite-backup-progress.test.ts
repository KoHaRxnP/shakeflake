import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { backupSqliteDatabase } from "../packages/audit-store/src/index.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("SQLite backup progress", () => {
  it("reports native backup progress and publishes a verified backup", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-progress-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      const insert = source.prepare("INSERT INTO sample VALUES (?)");
      for (let index = 0; index < 256; index++) {
        insert.run(String(index).padStart(4, "0") + "x".repeat(4092));
      }

      const progress: Array<{ remainingPages: number; totalPages: number; frozen: boolean }> = [];
      const result = await backupSqliteDatabase(
        source,
        join(directory, "backup.sqlite"),
        undefined,
        {
          rate: 1,
          onProgress: value => progress.push({
            remainingPages: value.remainingPages,
            totalPages: value.totalPages,
            frozen: Object.isFrozen(value)
          })
        }
      );

      expect(progress.length).toBeGreaterThan(0);
      expect(progress.every(value =>
        Number.isSafeInteger(value.remainingPages) &&
        Number.isSafeInteger(value.totalPages) &&
        value.remainingPages >= 0 &&
        value.totalPages >= value.remainingPages &&
        value.frozen
      )).toBe(true);
      expect(result.pagesCopied).toBeGreaterThan(0);
      expect(readdirSync(directory).sort()).toEqual([
        "backup.sqlite",
        "backup.sqlite.manifest.json"
      ]);
    } finally {
      source.close();
    }
  });

  it("restarts around bounded writes from another connection and includes the final source state", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-progress-"));
    directories.push(directory);
    const sourcePath = join(directory, "source.sqlite");
    const destinationPath = join(directory, "backup.sqlite");
    const source = new DatabaseSync(sourcePath);
    const writer = new DatabaseSync(sourcePath);
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      const insertInitial = source.prepare("INSERT INTO sample VALUES (?)");
      for (let index = 0; index < 192; index++) {
        insertInitial.run(String(index).padStart(4, "0") + "x".repeat(4092));
      }
      writer.exec("CREATE TABLE IF NOT EXISTS external_writes (value INTEGER NOT NULL)");
      const insertExternal = writer.prepare("INSERT INTO external_writes VALUES (?)");
      let writesRemaining = 3;
      let progressEvents = 0;

      const result = await backupSqliteDatabase(
        source,
        destinationPath,
        undefined,
        {
          rate: 1,
          onProgress: () => {
            progressEvents++;
            if (writesRemaining > 0) {
              insertExternal.run(3 - writesRemaining);
              writesRemaining--;
            }
          }
        }
      );

      expect(progressEvents).toBeGreaterThan(3);
      expect(writesRemaining).toBe(0);
      const backupConnection = new DatabaseSync(destinationPath, { readOnly: true });
      try {
        const rows = backupConnection.prepare(
          "SELECT value FROM external_writes ORDER BY value"
        ).all() as Array<{ value: number }>;
        expect(rows.map(row => row.value)).toEqual([0, 1, 2]);
      } finally {
        backupConnection.close();
      }
      expect(result.pagesCopied).toBeGreaterThan(0);
    } finally {
      writer.close();
      source.close();
    }
  });

  it("cleans its staging file when the progress observer throws", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-progress-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      const insert = source.prepare("INSERT INTO sample VALUES (?)");
      for (let index = 0; index < 64; index++) {
        insert.run("x".repeat(4096));
      }

      await expect(backupSqliteDatabase(
        source,
        join(directory, "backup.sqlite"),
        undefined,
        {
          rate: 1,
          onProgress: () => {
            throw new Error("observer failed");
          }
        }
      )).rejects.toThrow("observer failed");
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      source.close();
    }
  });


  it("rejects a closed source connection without leaving staging files", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-progress-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value INTEGER NOT NULL)");
    source.close();

    await expect(backupSqliteDatabase(
      source,
      join(directory, "backup.sqlite")
    )).rejects.toThrow();
    expect(readdirSync(directory)).toEqual([]);
  });

  it("rejects invalid rates before creating staging files", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-progress-"));
    directories.push(directory);
    const source = new DatabaseSync(":memory:");
    try {
      await expect(backupSqliteDatabase(
        source,
        join(directory, "backup.sqlite"),
        undefined,
        { rate: 0 }
      )).rejects.toThrow("options.rate must be a positive safe integer.");
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      source.close();
    }
  });
});
