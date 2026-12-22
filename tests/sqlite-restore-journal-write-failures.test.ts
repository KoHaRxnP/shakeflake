import { afterEach, describe, expect, it, vi } from "vitest";
import * as fsPromises from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSqliteBackupGeneration,
  recoverSqliteBackupRestore,
  restoreSqliteBackup
} from "../packages/audit-store/src/index.js";

describe("SQLite restore journal publication failures", () => {
  let directory: string | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function fixture() {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-restore-journal-failure-"));
    const backupDirectory = join(directory, "backups");
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('replacement');");
    const generation = await createSqliteBackupGeneration(source, backupDirectory, { prefix: "test" });
    source.close();

    const targetPath = join(directory, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    target.close();

    return { targetPath, backupPath: generation.destinationPath, manifestPath: generation.manifestPath };
  }

  it("cleans staging after initial prepared-journal publication fails before the journal exists", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const originalLink = fsPromises.link.bind(fsPromises);
    vi.spyOn(fsPromises, "link").mockImplementation(async (source, destination) => {
      if (destination === journalPath) {
        const error = Object.assign(new Error("injected initial journal link failure"), { code: "EIO" });
        throw error;
      }
      return originalLink(source, destination);
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath)).rejects.toThrow("injected initial journal link failure");
    await expect(fsPromises.access(journalPath)).rejects.toThrow();

    const staged = (await fsPromises.readdir(directory!)).filter(name => name.startsWith(".target.sqlite.restore-"));
    expect(staged).toHaveLength(1);
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
    await expect(fsPromises.access(join(directory!, staged[0]!))).rejects.toThrow();

    const unchanged = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(unchanged.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { unchanged.close(); }
  });

  it("rolls back safely when publishing the previous-moved phase fails", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const originalRename = fsPromises.rename.bind(fsPromises);
    let injected = false;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (source, destination) => {
      if (!injected && destination === journalPath) {
        injected = true;
        const error = Object.assign(new Error("injected previous-moved journal rename failure"), { code: "EIO" });
        throw error;
      }
      return originalRename(source, destination);
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("injected previous-moved journal rename failure");
    expect(injected).toBe(true);
    await expect(fsPromises.access(targetPath)).rejects.toThrow();
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();

    const result = await recoverSqliteBackupRestore(targetPath);
    expect(result).toMatchObject({ status: "rolled-back", rollbackPath: null, reason: null });
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restored.close(); }
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    expect((await fsPromises.readdir(directory!)).some(name => name.startsWith(".target.sqlite.restore-"))).toBe(false);
  });

  it("recognizes the installed replacement when publishing the installed phase fails", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const originalRename = fsPromises.rename.bind(fsPromises);
    let journalUpdates = 0;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (source, destination) => {
      if (destination === journalPath) {
        journalUpdates++;
        if (journalUpdates === 2) {
          const error = Object.assign(new Error("injected installed journal rename failure"), { code: "EIO" });
          throw error;
        }
      }
      return originalRename(source, destination);
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("injected installed journal rename failure");
    expect(journalUpdates).toBe(2);
    await expect(fsPromises.access(targetPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();

    const result = await recoverSqliteBackupRestore(targetPath);
    expect(result).toMatchObject({ status: "completed", reason: null });
    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { installed.close(); }
    expect(result.rollbackPath).toMatch(/\.rollback-[0-9a-f-]{36}\.sqlite$/);
    await expect(fsPromises.access(result.rollbackPath!)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    expect((await fsPromises.readdir(directory!)).some(name => name.startsWith(".target.sqlite.restore-"))).toBe(false);
  });
});
