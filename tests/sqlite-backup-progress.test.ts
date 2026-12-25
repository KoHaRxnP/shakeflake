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
