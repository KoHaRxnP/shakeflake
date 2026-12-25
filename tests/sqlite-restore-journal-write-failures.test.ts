import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", { spy: true });
import * as fsPromises from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSqliteBackupGeneration,
  verifySqliteBackup,
  recoverSqliteBackupRestore,
  restoreSqliteBackup,
  rollbackSqliteBackup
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

  it("syncs the directory when rollback finally cleanup succeeds after an orphan-scan unlink failure", async () => {
    const { targetPath, backupPath } = await fixture();
    const firstRestore = await restoreSqliteBackup(backupPath, targetPath);
    const rollbackPath = firstRestore.rollbackPath!;
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    const originalOpen = fsPromises.open.bind(fsPromises);
    let manifestPath: string | undefined;
    let unlinkAttempts = 0;
    let directorySyncs = 0;

    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (typeof path === "string" && path.includes(".target.sqlite.rollback-manifest-")) {
        manifestPath = path;
        unlinkAttempts++;
        if (unlinkAttempts === 1) {
          throw Object.assign(new Error("injected orphan scan manifest unlink failure"), { code: "EIO" });
        }
      }
      return originalUnlink(path);
    });
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== directory) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "sync") {
            return async () => {
              directorySyncs++;
              return target.sync();
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });

    await expect(rollbackSqliteBackup(targetPath, rollbackPath)).resolves.toMatchObject({
      restoredPath: targetPath,
      integrity: "ok"
    });
    expect(unlinkAttempts).toBe(2);
    expect(directorySyncs).toBeGreaterThan(0);
    expect(manifestPath).toBeDefined();
    await expect(fsPromises.access(manifestPath!)).rejects.toThrow();
  });

  it("leaves a failed rollback manifest cleanup recoverable when restore is rejected before journaling", async () => {
    const { targetPath, backupPath } = await fixture();
    const firstRestore = await restoreSqliteBackup(backupPath, targetPath);
    const rollbackPath = firstRestore.rollbackPath!;
    const sidecarPath = targetPath + "-wal";
    await fsPromises.writeFile(sidecarPath, "active sidecar");

    const manifestPrefix = ".target.sqlite.rollback-manifest-";
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let temporaryManifest: string | undefined;
    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (typeof path === "string" && path.includes(manifestPrefix)) {
        temporaryManifest = path;
        throw Object.assign(new Error("injected rollback manifest cleanup failure"), { code: "EIO" });
      }
      return originalUnlink(path);
    });

    await expect(rollbackSqliteBackup(targetPath, rollbackPath))
      .rejects.toThrow("Restore target has SQLite sidecar files");
    expect(temporaryManifest).toBeDefined();
    await expect(fsPromises.access(temporaryManifest!)).resolves.toBeUndefined();

    vi.mocked(fsPromises.unlink).mockRestore();
    await fsPromises.unlink(sidecarPath);
    await expect(recoverSqliteBackupRestore(targetPath))
      .resolves.toMatchObject({ status: "nothing-to-recover" });
    await expect(fsPromises.access(temporaryManifest!)).rejects.toThrow();
  });

  it("rejects a symlinked backup manifest without reading its referent", async ({ skip }) => {
    const { backupPath, manifestPath } = await fixture();
    const referentPath = join(directory!, "manifest-referent.json");
    const manifestBytes = await fsPromises.readFile(manifestPath);
    await fsPromises.writeFile(referentPath, manifestBytes);
    await fsPromises.unlink(manifestPath);
    try {
      await fsPromises.symlink(referentPath, manifestPath, "file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP"].includes(String(code))) {
        skip();
        return;
      }
      throw error;
    }

    await expect(verifySqliteBackup(backupPath, manifestPath))
      .rejects.toThrow("SQLite backup manifest must be a regular, non-symlink file.");
    expect((await fsPromises.lstat(manifestPath)).isSymbolicLink()).toBe(true);
    expect(await fsPromises.readFile(referentPath)).toEqual(manifestBytes);
  });

  it("rejects a symlinked restore journal without changing its target or referent", async ({ skip }) => {
    const { targetPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const referentPath = join(directory!, "journal-referent.json");
    const referentBytes = Buffer.from("{\n  \"not\": \"a restore journal\"\n}\n");
    await fsPromises.writeFile(referentPath, referentBytes);
    const targetBytes = await fsPromises.readFile(targetPath);

    try {
      await fsPromises.symlink(referentPath, journalPath, "file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP"].includes(String(code))) {
        skip();
        return;
      }
      throw error;
    }

    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null,
      reason: "Restore journal is unreadable."
    });
    expect((await fsPromises.lstat(journalPath)).isSymbolicLink()).toBe(true);
    expect(await fsPromises.readFile(referentPath)).toEqual(referentBytes);
    expect(await fsPromises.readFile(targetPath)).toEqual(targetBytes);
  });

  it("rejects a journal modified through the opened descriptor during recovery", async () => {
    const { targetPath, stagedPath, journalPath } = await preparePreviousMovedJournal();
    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as {
      rollbackPath: string;
    };
    const rollbackPath = journal.rollbackPath;
    const journalBytes = await fsPromises.readFile(journalPath);
    const stagedBytes = await fsPromises.readFile(stagedPath);
    const rollbackBytes = await fsPromises.readFile(rollbackPath);
    const originalOpen = fsPromises.open.bind(fsPromises);
    let mutationInjected = false;

    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== journalPath) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "read") {
            return async (buffer: Buffer, offset: number, length: number, position: number | null) => {
              const result = await target.read(buffer, offset, length, position);
              if (!mutationInjected && result.bytesRead > 0) {
                mutationInjected = true;
                const changed = Buffer.from(journalBytes);
                changed[0] = changed[0] === 0x7b ? 0x5b : 0x7b;
                await fsPromises.writeFile(journalPath, changed);
              }
              return result;
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });

    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null,
      reason: "Restore journal is unreadable."
    });
    expect(mutationInjected).toBe(true);
    expect(await fsPromises.readFile(stagedPath)).toEqual(stagedBytes);
    expect(await fsPromises.readFile(rollbackPath)).toEqual(rollbackBytes);
    await expect(fsPromises.access(targetPath)).rejects.toThrow();
    expect(await fsPromises.readFile(journalPath)).not.toEqual(journalBytes);
  });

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

  it("keeps the installed journal authoritative when final journal removal fails", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let injected = false;
    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (path === journalPath && !injected) {
        injected = true;
        const error = Object.assign(new Error("injected final journal unlink failure"), { code: "EIO" });
        throw error;
      }
      return originalUnlink(path);
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("injected final journal unlink failure");
    expect(injected).toBe(true);
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();

    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as { phase: string };
    expect(journal.phase).toBe("installed");
    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { installed.close(); }

    vi.mocked(fsPromises.unlink).mockRestore();
    const recovered = await recoverSqliteBackupRestore(targetPath);
    expect(recovered).toMatchObject({ status: "completed", reason: null });
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    expect(recovered.rollbackPath).toMatch(/\.sqlite\.rollback-[0-9a-f-]{36}\.sqlite$/);
    await expect(fsPromises.access(recovered.rollbackPath!)).resolves.toBeUndefined();
  });

  it("treats journal removal as committed when the following directory sync fails", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const directoryPath = directory!;
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    const originalOpen = fsPromises.open.bind(fsPromises);
    let journalRemoved = false;
    let syncFailureInjected = false;

    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      await originalUnlink(path);
      if (path === journalPath) journalRemoved = true;
    });
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (journalRemoved && args[0] === directoryPath && !syncFailureInjected) {
        return new Proxy(handle, {
          get(target, property) {
            if (property === "sync") {
              return async () => {
                syncFailureInjected = true;
                const error = Object.assign(new Error("injected post-commit directory sync failure"), { code: "EIO" });
                throw error;
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
        });
      }
      return handle;
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("injected post-commit directory sync failure");
    expect(journalRemoved).toBe(true);
    expect(syncFailureInjected).toBe(true);
    await expect(fsPromises.access(journalPath)).rejects.toThrow();

    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { installed.close(); }

    vi.mocked(fsPromises.unlink).mockRestore();
    vi.mocked(fsPromises.open).mockRestore();
    const recovered = await recoverSqliteBackupRestore(targetPath);
    expect(recovered).toMatchObject({ status: "nothing-to-recover", rollbackPath: null, reason: null });
    const files = await fsPromises.readdir(directoryPath);
    const rollbackName = files.find(name => name.startsWith("target.sqlite.rollback-") && name.endsWith(".sqlite"));
    expect(rollbackName).toBeDefined();
    const rollback = new DatabaseSync(join(directoryPath, rollbackName!), { readOnly: true });
    try {
      expect(rollback.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { rollback.close(); }
    expect(files.some(name => name.startsWith(".target.sqlite.restore-"))).toBe(false);
    expect(await recoverSqliteBackupRestore(targetPath)).toMatchObject({ status: "nothing-to-recover" });
  });


  it("recovers the original database when syncing the previous-target rename fails", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const directoryPath = directory!;
    const originalOpen = fsPromises.open.bind(fsPromises);
    let injected = false;

    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== directoryPath) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "sync") {
            return async () => {
              const names = await fsPromises.readdir(directoryPath);
              const targetExists = await fsPromises.access(targetPath).then(() => true, () => false);
              const rollbackExists = names.some(name => name.startsWith("target.sqlite.rollback-") && name.endsWith(".sqlite"));
              if (!injected && !targetExists && rollbackExists) {
                injected = true;
                throw Object.assign(new Error("injected previous-target directory sync failure"), { code: "EIO" });
              }
              return target.sync();
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("injected previous-target directory sync failure");
    expect(injected).toBe(true);
    await expect(fsPromises.access(targetPath)).rejects.toThrow();
    const journalPath = targetPath + ".restore-journal.json";
    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as { phase: string };
    expect(journal.phase).toBe("prepared");

    vi.mocked(fsPromises.open).mockRestore();
    const recovered = await recoverSqliteBackupRestore(targetPath);
    expect(recovered).toMatchObject({ status: "rolled-back", rollbackPath: null, reason: null });
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restored.close(); }
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
  });

  it("completes the installed replacement when syncing its rename fails", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const directoryPath = directory!;
    const originalOpen = fsPromises.open.bind(fsPromises);
    let injected = false;

    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== directoryPath) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "sync") {
            return async () => {
              const names = await fsPromises.readdir(directoryPath);
              const targetExists = await fsPromises.access(targetPath).then(() => true, () => false);
              const rollbackExists = names.some(name => name.startsWith("target.sqlite.rollback-") && name.endsWith(".sqlite"));
              const stagedExists = names.some(name => name.startsWith(".target.sqlite.restore-") && name.endsWith(".tmp"));
              if (!injected && targetExists && rollbackExists && !stagedExists) {
                injected = true;
                throw Object.assign(new Error("injected installed-target directory sync failure"), { code: "EIO" });
              }
              return target.sync();
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("injected installed-target directory sync failure");
    expect(injected).toBe(true);
    const journalPath = targetPath + ".restore-journal.json";
    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as { phase: string };
    expect(journal.phase).toBe("previous-moved");
    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { installed.close(); }

    vi.mocked(fsPromises.open).mockRestore();
    const recovered = await recoverSqliteBackupRestore(targetPath);
    expect(recovered).toMatchObject({ status: "completed", reason: null });
    expect(recovered.rollbackPath).toMatch(/\.rollback-[0-9a-f-]{36}\.sqlite$/);
    await expect(fsPromises.access(recovered.rollbackPath!)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
  });

  async function prepareInstalledJournal() {
    const fixtureResult = await fixture();
    const journalPath = fixtureResult.targetPath + ".restore-journal.json";
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let injected = false;
    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (path === journalPath && !injected) {
        injected = true;
        const error = Object.assign(new Error("injected restore-side journal unlink failure"), { code: "EIO" });
        throw error;
      }
      return originalUnlink(path);
    });
    await expect(restoreSqliteBackup(fixtureResult.backupPath, fixtureResult.targetPath, fixtureResult.manifestPath))
      .rejects.toThrow("injected restore-side journal unlink failure");
    expect(injected).toBe(true);
    vi.restoreAllMocks();
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();
    return { ...fixtureResult, journalPath };
  }

  it("keeps recovery retryable when recovery itself cannot remove the journal", async () => {
    const { targetPath, journalPath } = await prepareInstalledJournal();
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let injected = false;
    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (path === journalPath && !injected) {
        injected = true;
        const error = Object.assign(new Error("injected recovery journal unlink failure"), { code: "EIO" });
        throw error;
      }
      return originalUnlink(path);
    });

    await expect(recoverSqliteBackupRestore(targetPath)).rejects.toThrow("injected recovery journal unlink failure");
    expect(injected).toBe(true);
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();
    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as { phase: string };
    expect(journal.phase).toBe("installed");

    vi.mocked(fsPromises.unlink).mockRestore();
    const retried = await recoverSqliteBackupRestore(targetPath);
    expect(retried).toMatchObject({ status: "completed", reason: null });
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    expect(retried.rollbackPath).toMatch(/\.rollback-[0-9a-f-]{36}\.sqlite$/);
    await expect(fsPromises.access(retried.rollbackPath!)).resolves.toBeUndefined();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
  });

  it("treats recovery journal removal as committed when its directory sync fails", async () => {
    const { targetPath, journalPath } = await prepareInstalledJournal();
    const directoryPath = directory!;
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    const originalOpen = fsPromises.open.bind(fsPromises);
    let journalRemoved = false;
    let syncFailureInjected = false;

    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      await originalUnlink(path);
      if (path === journalPath) journalRemoved = true;
    });
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (journalRemoved && args[0] === directoryPath && !syncFailureInjected) {
        return new Proxy(handle, {
          get(target, property) {
            if (property === "sync") {
              return async () => {
                syncFailureInjected = true;
                const error = Object.assign(new Error("injected recovery post-commit directory sync failure"), { code: "EIO" });
                throw error;
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
        });
      }
      return handle;
    });

    await expect(recoverSqliteBackupRestore(targetPath))
      .rejects.toThrow("injected recovery post-commit directory sync failure");
    expect(journalRemoved).toBe(true);
    expect(syncFailureInjected).toBe(true);
    await expect(fsPromises.access(journalPath)).rejects.toThrow();

    vi.mocked(fsPromises.unlink).mockRestore();
    vi.mocked(fsPromises.open).mockRestore();
    const retried = await recoverSqliteBackupRestore(targetPath);
    expect(retried).toMatchObject({ status: "nothing-to-recover", rollbackPath: null, reason: null });
    const files = await fsPromises.readdir(directoryPath);
    const rollbackName = files.find(name => name.startsWith("target.sqlite.rollback-") && name.endsWith(".sqlite"));
    expect(rollbackName).toBeDefined();
    const rollback = new DatabaseSync(join(directoryPath, rollbackName!), { readOnly: true });
    try {
      expect(rollback.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { rollback.close(); }
    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { installed.close(); }
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
  });


  it("reports recovery orphan-cleanup directory-sync failure after journal commit", async () => {
    const { targetPath, journalPath } = await prepareInstalledJournal();
    const directoryPath = directory!;
    const uuid = "12345678-1234-4234-8234-123456789abc";
    const orphanPath = targetPath + ".restore-journal.json.tmp-" + uuid;
    await fsPromises.writeFile(orphanPath, "orphan");

    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    const originalOpen = fsPromises.open.bind(fsPromises);
    let orphanRemoved = false;
    let syncFailureInjected = false;

    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      await originalUnlink(path);
      if (path === orphanPath) orphanRemoved = true;
    });
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (orphanRemoved && args[0] === directoryPath && !syncFailureInjected) {
        return new Proxy(handle, {
          get(target, property) {
            if (property === "sync") {
              return async () => {
                syncFailureInjected = true;
                throw Object.assign(new Error("injected recovery orphan-cleanup directory sync failure"), { code: "EIO" });
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          }
        });
      }
      return handle;
    });

    await expect(recoverSqliteBackupRestore(targetPath))
      .rejects.toThrow("injected recovery orphan-cleanup directory sync failure");
    expect(orphanRemoved).toBe(true);
    expect(syncFailureInjected).toBe(true);
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    await expect(fsPromises.access(orphanPath)).rejects.toThrow();

    vi.mocked(fsPromises.unlink).mockRestore();
    vi.mocked(fsPromises.open).mockRestore();
    const retried = await recoverSqliteBackupRestore(targetPath);
    expect(retried).toMatchObject({ status: "nothing-to-recover", rollbackPath: null, reason: null });

    const files = await fsPromises.readdir(directoryPath);
    const rollbackName = files.find(name => name.startsWith("target.sqlite.rollback-") && name.endsWith(".sqlite"));
    expect(rollbackName).toBeDefined();
    const rollback = new DatabaseSync(join(directoryPath, rollbackName!), { readOnly: true });
    try {
      expect(rollback.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { rollback.close(); }
    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { installed.close(); }
  });


  async function preparePreviousMovedJournal() {
    const fixtureResult = await fixture();
    const journalPath = fixtureResult.targetPath + ".restore-journal.json";
    const originalRename = fsPromises.rename.bind(fsPromises);
    let injected = false;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (source, destination) => {
      if (!injected && destination === journalPath) {
        injected = true;
        const error = Object.assign(new Error("injected previous-moved phase publication failure"), { code: "EIO" });
        throw error;
      }
      return originalRename(source, destination);
    });
    await expect(restoreSqliteBackup(fixtureResult.backupPath, fixtureResult.targetPath, fixtureResult.manifestPath))
      .rejects.toThrow("injected previous-moved phase publication failure");
    expect(injected).toBe(true);
    vi.restoreAllMocks();
    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as { stagedPath: string; rollbackPath: string; phase: string };
    expect(journal.phase).toBe("prepared");
    await expect(fsPromises.access(journal.stagedPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(journal.rollbackPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(fixtureResult.targetPath)).rejects.toThrow();
    return { ...fixtureResult, journalPath, stagedPath: journal.stagedPath };
  }

  it("retries a transient staged-file unlink failure during the same recovery pass", async () => {
    const { targetPath, stagedPath, journalPath } = await preparePreviousMovedJournal();
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let stagedAttempts = 0;
    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (path === stagedPath) {
        stagedAttempts++;
        if (stagedAttempts === 1) {
          const error = Object.assign(new Error("injected staged-file unlink failure"), { code: "EIO" });
          throw error;
        }
      }
      return originalUnlink(path);
    });

    const result = await recoverSqliteBackupRestore(targetPath);
    expect(result).toMatchObject({ status: "rolled-back", rollbackPath: null, reason: null });
    expect(stagedAttempts).toBe(2);
    await expect(fsPromises.access(stagedPath)).rejects.toThrow();
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restored.close(); }
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
  });

  it("leaves a staged orphan for a later no-journal cleanup pass after repeated unlink failures", async () => {
    const { targetPath, stagedPath, journalPath } = await preparePreviousMovedJournal();
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let stagedAttempts = 0;
    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (path === stagedPath) {
        stagedAttempts++;
        if (stagedAttempts <= 2) {
          const error = Object.assign(new Error("injected persistent staged-file unlink failure"), { code: "EIO" });
          throw error;
        }
      }
      return originalUnlink(path);
    });

    const result = await recoverSqliteBackupRestore(targetPath);
    expect(result).toMatchObject({ status: "rolled-back", rollbackPath: null, reason: null });
    expect(stagedAttempts).toBe(2);
    await expect(fsPromises.access(stagedPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalPath)).rejects.toThrow();

    vi.mocked(fsPromises.unlink).mockRestore();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
    await expect(fsPromises.access(stagedPath)).rejects.toThrow();
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restored.close(); }
  });

  it("retries orphan temporary cleanup on a later no-journal recovery without deleting lookalike files", async () => {
    const { targetPath } = await fixture();
    const uuid = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory!, ".target.sqlite.restore-" + uuid + ".tmp");
    const journalTemporaryPath = targetPath + ".restore-journal.json.tmp-" + uuid;
    const rollbackManifestTemporaryPath = join(directory!, ".target.sqlite.rollback-manifest-" + uuid + ".tmp");
    const lookalikePath = join(directory!, ".target.sqlite.restore-not-a-uuid.tmp");
    const invalidVersionPath = join(directory!, ".target.sqlite.restore-12345678-1234-1234-8234-123456789abc.tmp");
    const invalidVariantPath = targetPath + ".restore-journal.json.tmp-12345678-1234-4234-7234-123456789abc";
    for (const path of [
      stagedPath, journalTemporaryPath, rollbackManifestTemporaryPath,
      lookalikePath, invalidVersionPath, invalidVariantPath
    ]) {
      await fsPromises.writeFile(path, "orphan");
    }
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let stagedAttempts = 0;
    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (path === stagedPath) {
        stagedAttempts++;
        if (stagedAttempts === 1) {
          const error = Object.assign(new Error("injected orphan cleanup unlink failure"), { code: "EIO" });
          throw error;
        }
      }
      return originalUnlink(path);
    });

    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
    expect(stagedAttempts).toBe(1);
    await expect(fsPromises.access(stagedPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalTemporaryPath)).rejects.toThrow();
    await expect(fsPromises.access(rollbackManifestTemporaryPath)).rejects.toThrow();
    await expect(fsPromises.access(lookalikePath)).resolves.toBeUndefined();
    await expect(fsPromises.access(invalidVersionPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(invalidVariantPath)).resolves.toBeUndefined();

    vi.mocked(fsPromises.unlink).mockRestore();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
    await expect(fsPromises.access(stagedPath)).rejects.toThrow();
    await expect(fsPromises.access(lookalikePath)).resolves.toBeUndefined();
  });

  it("retries recovery after syncing the rollback installation fails", async () => {
    const { targetPath, stagedPath, journalPath } = await preparePreviousMovedJournal();
    const directoryPath = directory!;
    const originalOpen = fsPromises.open.bind(fsPromises);
    let injected = false;

    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== directoryPath) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "sync") {
            return async () => {
              const names = await fsPromises.readdir(directoryPath);
              const targetExists = await fsPromises.access(targetPath).then(() => true, () => false);
              const rollbackExists = names.some(name => name.startsWith("target.sqlite.rollback-") && name.endsWith(".sqlite"));
              const stagedExists = names.some(name => name.startsWith(".target.sqlite.restore-") && name.endsWith(".tmp"));
              if (!injected && targetExists && !rollbackExists && stagedExists) {
                injected = true;
                throw Object.assign(new Error("injected recovery rollback directory sync failure"), { code: "EIO" });
              }
              return target.sync();
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });

    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null
    });
    expect(injected).toBe(true);
    await expect(fsPromises.access(targetPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(stagedPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();

    vi.mocked(fsPromises.open).mockRestore();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      rollbackPath: null,
      reason: null
    });
    await expect(fsPromises.access(stagedPath)).rejects.toThrow();
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restored.close(); }
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
  });


  it("preserves a conflict occupant across consecutive sync and rollback-install rename failures", async () => {
    const { targetPath, stagedPath, journalPath } = await preparePreviousMovedJournal();
    const directoryPath = directory!;
    const conflictBytes = Buffer.from("operator-owned unexpected target bytes");
    await fsPromises.writeFile(targetPath, conflictBytes);
    const originalOpen = fsPromises.open.bind(fsPromises);
    let syncFailureInjected = false;

    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== directoryPath) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "sync") {
            return async () => {
              const names = await fsPromises.readdir(directoryPath);
              const targetExists = await fsPromises.access(targetPath).then(() => true, () => false);
              const conflictExists = names.some(name => name.startsWith("target.sqlite.recovery-conflict-"));
              const rollbackExists = names.some(name => name.startsWith("target.sqlite.rollback-") && name.endsWith(".sqlite"));
              if (!syncFailureInjected && !targetExists && conflictExists && rollbackExists) {
                syncFailureInjected = true;
                throw Object.assign(new Error("injected conflict-preservation directory sync failure"), { code: "EIO" });
              }
              return target.sync();
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });

    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "manual-intervention"
    });
    expect(syncFailureInjected).toBe(true);
    await expect(fsPromises.access(targetPath)).rejects.toThrow();
    const conflictName = (await fsPromises.readdir(directoryPath))
      .find(name => name.startsWith("target.sqlite.recovery-conflict-"));
    expect(conflictName).toBeDefined();
    const conflictPath = join(directoryPath, conflictName!);
    expect(await fsPromises.readFile(conflictPath)).toEqual(conflictBytes);
    await expect(fsPromises.access(stagedPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();

    vi.mocked(fsPromises.open).mockRestore();
    const originalRename = fsPromises.rename.bind(fsPromises);
    let installFailureInjected = false;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (source, destination) => {
      if (!installFailureInjected && source.toString().includes(".rollback-") && destination === targetPath) {
        installFailureInjected = true;
        throw Object.assign(new Error("injected rollback-install rename failure"), { code: "EIO" });
      }
      return originalRename(source, destination);
    });
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "manual-intervention"
    });
    expect(installFailureInjected).toBe(true);
    await expect(fsPromises.access(targetPath)).rejects.toThrow();
    await expect(fsPromises.access(conflictPath)).resolves.toBeUndefined();
    expect(await fsPromises.readFile(conflictPath)).toEqual(conflictBytes);
    await expect(fsPromises.access(stagedPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();

    vi.mocked(fsPromises.rename).mockRestore();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      rollbackPath: null,
      reason: null
    });
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restored.close(); }
    expect(await fsPromises.readFile(conflictPath)).toEqual(conflictBytes);
    await expect(fsPromises.access(stagedPath)).rejects.toThrow();
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
  });


  it("rejects a staged backup replaced after validation but before installation", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const replacementPath = join(directory!, "replacement-staged-occupant.sqlite");
    const replacement = new DatabaseSync(replacementPath);
    replacement.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('substitute');");
    replacement.close();

    const originalRename = fsPromises.rename.bind(fsPromises);
    let replacementInjected = false;
    let stagedPath: string | undefined;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (sourcePath, destinationPath) => {
      if (!replacementInjected && destinationPath === targetPath
        && sourcePath.toString().includes(".target.sqlite.restore-")) {
        replacementInjected = true;
        stagedPath = sourcePath.toString();
        await originalRename(sourcePath, stagedPath + ".validated-original");
        await fsPromises.copyFile(replacementPath, stagedPath);
      }
      return originalRename(sourcePath, destinationPath);
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("SQLite database SHA-256 digest does not match the expected value.");
    expect(replacementInjected).toBe(true);
    expect(stagedPath).toBeDefined();
    await expect(fsPromises.access(targetPath)).resolves.toBeUndefined();
    const journalPath = targetPath + ".restore-journal.json";
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();

    vi.mocked(fsPromises.rename).mockRestore();
    const recovered = await recoverSqliteBackupRestore(targetPath);
    expect(recovered).toMatchObject({ status: "rolled-back", rollbackPath: null, reason: null });
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restored.close(); }
    expect(await fsPromises.readFile(stagedPath! + ".validated-original")).not.toEqual(
      await fsPromises.readFile(targetPath)
    );
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
  });

  it("detects a rollback candidate replaced after validation but before installation", async () => {
    const { targetPath, stagedPath, journalPath } = await preparePreviousMovedJournal();
    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as {
      rollbackPath: string;
    };
    const rollbackPath = journal.rollbackPath;
    const originalRollback = await fsPromises.readFile(rollbackPath);
    const stagedBytes = await fsPromises.readFile(stagedPath);
    const replacementPath = join(directory!, "replacement-occupant.sqlite");
    const replacement = new DatabaseSync(replacementPath);
    replacement.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('substitute');");
    replacement.close();

    const originalRename = fsPromises.rename.bind(fsPromises);
    let replacementInjected = false;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (sourcePath, destinationPath) => {
      if (!replacementInjected && sourcePath === rollbackPath && destinationPath === targetPath) {
        replacementInjected = true;
        await originalRename(rollbackPath, rollbackPath + ".validated-original");
        await fsPromises.copyFile(replacementPath, rollbackPath);
      }
      return originalRename(sourcePath, destinationPath);
    });

    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath,
      reason: "Rollback replacement could not be completed; recovery state was preserved for a later retry."
    });
    expect(replacementInjected).toBe(true);
    await expect(fsPromises.access(targetPath)).rejects.toThrow();
    expect(await fsPromises.readFile(rollbackPath)).not.toEqual(originalRollback);
    expect(await fsPromises.readFile(rollbackPath + ".validated-original")).toEqual(originalRollback);
    expect(await fsPromises.readFile(stagedPath)).toEqual(stagedBytes);
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();
  });

  it("preserves an unexpected target when moving it to a conflict path fails", async () => {
    const { targetPath, stagedPath, journalPath } = await preparePreviousMovedJournal();
    const unexpectedBytes = Buffer.from("unexpected target occupant");
    await fsPromises.writeFile(targetPath, unexpectedBytes);
    const originalRename = fsPromises.rename.bind(fsPromises);
    let injected = false;
    vi.spyOn(fsPromises, "rename").mockImplementation(async (source, destination) => {
      if (!injected && source === targetPath && destination.toString().includes(".recovery-conflict-")) {
        injected = true;
        throw Object.assign(new Error("injected conflict preservation rename failure"), { code: "EIO" });
      }
      return originalRename(source, destination);
    });

    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "manual-intervention"
    });
    expect(injected).toBe(true);
    expect(await fsPromises.readFile(targetPath)).toEqual(unexpectedBytes);
    await expect(fsPromises.access(stagedPath)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalPath)).resolves.toBeUndefined();
    const rollbackName = (await fsPromises.readdir(directory!))
      .find(name => name.startsWith("target.sqlite.rollback-") && name.endsWith(".sqlite"));
    expect(rollbackName).toBeDefined();
    const rollbackPath = join(directory!, rollbackName!);
    const rollback = new DatabaseSync(rollbackPath, { readOnly: true });
    try {
      expect(rollback.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { rollback.close(); }

    vi.mocked(fsPromises.rename).mockRestore();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      rollbackPath: null,
      reason: null
    });
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restored.close(); }
    const conflictName = (await fsPromises.readdir(directory!))
      .find(name => name.startsWith("target.sqlite.recovery-conflict-"));
    expect(conflictName).toBeDefined();
    expect(await fsPromises.readFile(join(directory!, conflictName!))).toEqual(unexpectedBytes);
    await expect(fsPromises.access(stagedPath)).rejects.toThrow();
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
  });


  it("rejects restore journal paths with non-RFC-4122 UUID tokens without touching recovery files", async () => {
    const { targetPath } = await preparePreviousMovedJournal();
    const journalPath = targetPath + ".restore-journal.json";
    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as {
      stagedPath: string;
      rollbackPath: string;
      phase: string;
    };
    expect(journal.phase).toBe("prepared");
    const invalidToken = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const originalToken = journal.stagedPath.match(/\.restore-([a-f0-9-]{36})\.tmp$/i)?.[1];
    expect(originalToken).toBeDefined();
    journal.stagedPath = journal.stagedPath.replace(originalToken!, invalidToken);
    journal.rollbackPath = journal.rollbackPath.replace(originalToken!, invalidToken);
    await fsPromises.writeFile(journalPath, JSON.stringify(journal) + "\n");

    const stagedPath = join(directory!, ".target.sqlite.restore-" + originalToken + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + originalToken + ".sqlite";
    const journalBytes = await fsPromises.readFile(journalPath);
    const stagedBytes = await fsPromises.readFile(stagedPath);
    const rollbackBytes = await fsPromises.readFile(rollbackPath);

    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null,
      reason: "Restore journal has an invalid format or target binding."
    });
    expect(await fsPromises.readFile(journalPath)).toEqual(journalBytes);
    expect(await fsPromises.readFile(stagedPath)).toEqual(stagedBytes);
    expect(await fsPromises.readFile(rollbackPath)).toEqual(rollbackBytes);
    await expect(fsPromises.access(targetPath)).rejects.toThrow();
  });


  it("cleans a published journal temporary hard link after a successful restore", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const temporaryPrefix = journalPath + ".tmp-";
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let injected = false;
    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (!injected && String(path).startsWith(temporaryPrefix)) {
        injected = true;
        throw Object.assign(new Error("injected journal temporary unlink failure"), { code: "EIO" });
      }
      return originalUnlink(path);
    });

    const result = await restoreSqliteBackup(backupPath, targetPath, manifestPath);
    expect(injected).toBe(true);
    expect(result.integrity).toBe("ok");
    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { installed.close(); }

    const entries = await fsPromises.readdir(directory!);
    expect(entries.some(name => name.startsWith("target.sqlite.restore-journal.json.tmp-"))).toBe(false);
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
    expect(result.rollbackPath).toMatch(/\.rollback-[0-9a-f-]{36}\.sqlite$/);
    await expect(fsPromises.access(result.rollbackPath!)).resolves.toBeUndefined();
  });

  it("treats restore as committed when orphan-journal cleanup sync fails", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const temporaryPrefix = journalPath + ".tmp-";
    const directoryPath = directory!;
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    const originalOpen = fsPromises.open.bind(fsPromises);
    let temporaryUnlinkFailed = false;
    let cleanupSyncFailed = false;

    vi.spyOn(fsPromises, "unlink").mockImplementation(async path => {
      if (!temporaryUnlinkFailed && String(path).startsWith(temporaryPrefix)) {
        temporaryUnlinkFailed = true;
        throw Object.assign(new Error("injected journal temporary unlink failure"), { code: "EIO" });
      }
      return originalUnlink(path);
    });
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== directoryPath) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "sync") {
            return async () => {
              const journalExists = await fsPromises.access(journalPath).then(() => true, () => false);
              const temporaryExists = (await fsPromises.readdir(directoryPath)).some(name => name.startsWith("target.sqlite.restore-journal.json.tmp-"));
              if (!cleanupSyncFailed && temporaryUnlinkFailed && !journalExists && !temporaryExists) {
                cleanupSyncFailed = true;
                throw Object.assign(new Error("injected orphan cleanup directory sync failure"), { code: "EIO" });
              }
              return target.sync();
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("injected orphan cleanup directory sync failure");
    expect(temporaryUnlinkFailed).toBe(true);
    expect(cleanupSyncFailed).toBe(true);
    await expect(fsPromises.access(journalPath)).rejects.toThrow();

    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { installed.close(); }

    vi.mocked(fsPromises.unlink).mockRestore();
    vi.mocked(fsPromises.open).mockRestore();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "nothing-to-recover",
      rollbackPath: null,
      reason: null
    });
    const rollbackNames = (await fsPromises.readdir(directoryPath)).filter(name =>
      name.startsWith("target.sqlite.rollback-") && name.endsWith(".sqlite"));
    expect(rollbackNames).toHaveLength(1);
    await expect(fsPromises.access(join(directoryPath, rollbackNames[0]!))).resolves.toBeUndefined();
    expect((await fsPromises.readdir(directoryPath)).some(name => name.startsWith("target.sqlite.restore-journal.json.tmp-"))).toBe(false);
  });

  it("recovers from a previous-moved journal rename whose directory sync fails", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const directoryPath = directory!;
    const originalOpen = fsPromises.open.bind(fsPromises);
    let injected = false;

    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== directoryPath) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "sync") {
            return async () => {
              if (!injected) {
                const journalExists = await fsPromises.access(journalPath).then(() => true, () => false);
                if (journalExists) {
                  const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as { phase: string };
                  if (journal.phase === "previous-moved") {
                  injected = true;
                    throw Object.assign(new Error("injected previous-moved journal directory sync failure"), { code: "EIO" });
                  }
                }
              }
              return target.sync();
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("injected previous-moved journal directory sync failure");
    expect(injected).toBe(true);
    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as { phase: string };
    expect(journal.phase).toBe("previous-moved");
    await expect(fsPromises.access(targetPath)).rejects.toThrow();

    vi.mocked(fsPromises.open).mockRestore();
    await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      rollbackPath: null,
      reason: null
    });
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restored.close(); }
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
  });

  it("completes from an installed journal rename whose directory sync fails", async () => {
    const { targetPath, backupPath, manifestPath } = await fixture();
    const journalPath = targetPath + ".restore-journal.json";
    const directoryPath = directory!;
    const originalOpen = fsPromises.open.bind(fsPromises);
    let injected = false;

    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (args[0] !== directoryPath) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "sync") {
            return async () => {
              if (!injected) {
                const journalExists = await fsPromises.access(journalPath).then(() => true, () => false);
                if (journalExists) {
                  const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as { phase: string };
                  if (journal.phase === "installed") {
                  injected = true;
                    throw Object.assign(new Error("injected installed journal directory sync failure"), { code: "EIO" });
                  }
                }
              }
              return target.sync();
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });

    await expect(restoreSqliteBackup(backupPath, targetPath, manifestPath))
      .rejects.toThrow("injected installed journal directory sync failure");
    expect(injected).toBe(true);
    const journal = JSON.parse(await fsPromises.readFile(journalPath, "utf8")) as { phase: string };
    expect(journal.phase).toBe("installed");
    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { installed.close(); }

    vi.mocked(fsPromises.open).mockRestore();
    const recovered = await recoverSqliteBackupRestore(targetPath);
    expect(recovered).toMatchObject({ status: "completed", reason: null });
    expect(recovered.rollbackPath).toMatch(/\\.sqlite\\.rollback-[0-9a-f-]{36}\\.sqlite$/);
    await expect(fsPromises.access(recovered.rollbackPath!)).resolves.toBeUndefined();
    await expect(fsPromises.access(journalPath)).rejects.toThrow();
  });

});
