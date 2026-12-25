import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", { spy: true });
import * as fsPromises from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SqliteRecoveryManager,
  createSqliteBackupGeneration,
  withSqliteFilesystemLock
} from "../packages/audit-store/src/index.js";

describe("SQLite recovery manager diagnostics", () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("fails fast during rotation and reports target lock metadata without changing it", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const targetPath = join(directory, "target.sqlite");
    const rotationLockPath = join(resolve(directory), ".shakeflake.rotation.lock");
    const targetLockPath = resolve(targetPath) + ".shakeflake-operation.lock";

    let releaseRotation!: () => void;
    let releaseTarget!: () => void;
    let rotationAcquired!: () => void;
    let targetAcquired!: () => void;
    const rotationReady = new Promise<void>(resolveReady => { rotationAcquired = resolveReady; });
    const targetReady = new Promise<void>(resolveReady => { targetAcquired = resolveReady; });
    const rotationGate = new Promise<void>(resolveGate => { releaseRotation = resolveGate; });
    const targetGate = new Promise<void>(resolveGate => { releaseTarget = resolveGate; });

    const rotation = withSqliteFilesystemLock(rotationLockPath, async () => {
      rotationAcquired();
      await rotationGate;
    });
    const target = withSqliteFilesystemLock(targetLockPath, async () => {
      targetAcquired();
      await targetGate;
    });

    try {
      await Promise.all([rotationReady, targetReady]);
      const manager = new SqliteRecoveryManager(directory);
      await expect(manager.inspect(targetPath)).rejects.toThrow(/conflicting Shakeflake filesystem operation lock/);

      releaseRotation();
      await rotation;

      const snapshot = await manager.inspect(targetPath);
      expect(snapshot.observation).toEqual({
        consistency: "component-wise-point-in-time",
        generationInventory: "rotation-lock-consistent",
        crossComponentAtomicity: false
      });
      expect(snapshot.locks.rotation.status).toBe("missing");
      expect(snapshot.locks.target?.status).toBe("valid");
      expect(snapshot.locks.target?.status === "valid"
        ? snapshot.locks.target.owner.token
        : null).toMatch(/^[0-9a-f-]{36}$/i);
      expect(snapshot.restore?.status).toBe("none");

      releaseTarget();
      await target;

      const afterRelease = await manager.inspect(targetPath);
      expect(afterRelease.observation.generationInventory).toBe("rotation-lock-consistent");
      expect(afterRelease.observation.crossComponentAtomicity).toBe(false);
      expect(afterRelease.locks.rotation.status).toBe("missing");
      expect(afterRelease.locks.target?.status).toBe("missing");
    } finally {
      releaseRotation();
      releaseTarget();
      await Promise.allSettled([rotation, target]);
    }
  });

  it("rejects recovery while another target operation owns the lock without changing recovery artifacts", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const targetPath = join(directory, "target.sqlite");
    const stagedPath = join(directory, ".target.sqlite.restore-12345678-1234-4234-8234-123456789abc.tmp");
    const rollbackPath = targetPath + ".rollback-12345678-1234-4234-8234-123456789abc.sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('preserve');");
    target.close();
    await fs.writeFile(stagedPath, "staged-candidate");
    await fs.writeFile(rollbackPath, "rollback-candidate");
    await fs.writeFile(journalPath, '{"format":"shakeflake-sqlite-restore-journal","version":1');
    const artifactPaths = [targetPath, stagedPath, rollbackPath, journalPath];
    const before = await Promise.all(artifactPaths.map(path => fs.readFile(path)));

    const lockPath = resolve(targetPath) + ".shakeflake-operation.lock";
    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>(resolveReady => { acquired = resolveReady; });
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });
    const operation = withSqliteFilesystemLock(lockPath, async () => {
      acquired();
      await gate;
    });
    const manager = new SqliteRecoveryManager(directory);
    try {
      await ready;
      await expect(manager.recover(targetPath)).rejects.toThrow(/conflicting Shakeflake filesystem operation lock/);
      const after = await Promise.all(artifactPaths.map(path => fs.readFile(path)));
      for (let index = 0; index < before.length; index++) {
        expect(after[index]).toEqual(before[index]);
      }
    } finally {
      release();
      await operation;
    }

    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      reason: "Restore journal is unreadable."
    });
    const final = await Promise.all(artifactPaths.map(path => fs.readFile(path)));
    for (let index = 0; index < before.length; index++) {
      expect(final[index]).toEqual(before[index]);
    }
  });

  it("rejects an empty target path instead of silently omitting target diagnostics", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.inspect(" ")).rejects.toThrow(/targetPath/);
  });

  it("lists retained rollback databases and reports SQLite integrity without modifying them", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const backupDirectory = join(directory, "backups");
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('backup');");
    const generation = await createSqliteBackupGeneration(source, backupDirectory, { prefix: "test" });
    const targetPath = join(directory, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    target.close();

    const manager = new SqliteRecoveryManager(backupDirectory, { prefix: "test" });
    const restored = await manager.restoreGeneration(generation.generationId, targetPath);
    source.close();

    expect(restored.rollbackPath).not.toBeNull();
    const fs = await import("node:fs/promises");
    const before = await fs.readFile(restored.rollbackPath!);
    const snapshot = await manager.inspect(targetPath);
    expect(snapshot.rollbackFiles).toHaveLength(1);
    expect(snapshot.rollbackFiles?.[0]).toMatchObject({
      path: restored.rollbackPath, status: "valid", sizeBytes: before.byteLength
    });
    expect(snapshot.rollbackFiles?.[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
    const after = await fs.readFile(restored.rollbackPath!);
    expect(after.equals(before)).toBe(true);
  });

  it("inspects a partially pruned backup directory without hiding the orphan sidecar or valid generation", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const backupDirectory = join(directory, "backups");
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('retained');");
    const orphaned = await createSqliteBackupGeneration(source, backupDirectory, { prefix: "test" });
    const retained = await createSqliteBackupGeneration(source, backupDirectory, { prefix: "test" });
    source.close();

    // Model the durable intermediate state after the database unlink succeeded
    // but before its manifest could be removed.
    const fs = await import("node:fs/promises");
    await fs.unlink(orphaned.destinationPath);
    const orphanManifestBytes = await fs.readFile(orphaned.manifestPath);
    const manager = new SqliteRecoveryManager(backupDirectory, { prefix: "test" });
    const snapshot = await manager.inspect();

    expect(snapshot.generations).toHaveLength(2);
    expect(snapshot.generations.find(item => item.generationId === retained.generationId)).toMatchObject({
      status: "verified",
      destinationPath: retained.destinationPath,
      manifestPath: retained.manifestPath
    });
    expect(snapshot.generations.find(item => item.generationId === orphaned.generationId)).toMatchObject({
      status: "invalid",
      destinationPath: orphaned.destinationPath,
      manifestPath: orphaned.manifestPath,
      manifest: null,
      sizeBytes: null,
      error: "Backup database file is missing; orphan manifest preserved for operator inspection."
    });
    expect(await fs.readFile(orphaned.manifestPath)).toEqual(orphanManifestBytes);
    await expect(fs.readFile(retained.destinationPath)).resolves.toBeInstanceOf(Buffer);
    await expect(fs.readFile(retained.manifestPath)).resolves.toBeInstanceOf(Buffer);
  });

  it("reports corrupt rollback candidates without deleting them", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const targetPath = join(directory, "target.sqlite");
    const corruptPath = targetPath + ".rollback-00000000-0000-4000-8000-000000000000.sqlite";
    const fs = await import("node:fs/promises");
    await fs.writeFile(corruptPath, "not sqlite");
    const manager = new SqliteRecoveryManager(directory);
    const snapshot = await manager.inspect(targetPath);
    expect(snapshot.rollbackFiles).toHaveLength(1);
    expect(snapshot.rollbackFiles?.[0]?.status).toBe("invalid");
    expect(await fs.readFile(corruptPath, "utf8")).toBe("not sqlite");
  });
  it("explicitly rolls back an exact retained file and preserves both states", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const backupDirectory = join(directory, "backups");
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('restored');");
    const generation = await createSqliteBackupGeneration(source, backupDirectory, { prefix: "test" });
    const targetPath = join(directory, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    target.close();
    const manager = new SqliteRecoveryManager(backupDirectory, { prefix: "test" });
    const firstRestore = await manager.restoreGeneration(generation.generationId, targetPath);
    expect(firstRestore.rollbackPath).not.toBeNull();
    const originalRollbackPath = firstRestore.rollbackPath!;
    const originalBytes = await import("node:fs/promises").then(fs => fs.readFile(originalRollbackPath));

    const rollbackResult = await manager.rollback(targetPath, originalRollbackPath);
    source.close();
    expect(rollbackResult.integrity).toBe("ok");
    expect(rollbackResult.rollbackPath).not.toBeNull();
    expect(await import("node:fs/promises").then(fs => fs.readFile(originalRollbackPath))).toEqual(originalBytes);

    const restoredTarget = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restoredTarget.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { restoredTarget.close(); }

    const snapshot = await manager.inspect(targetPath);
    expect(snapshot.rollbackFiles?.map(file => file.path)).toContain(originalRollbackPath);
    expect(snapshot.rollbackFiles?.some(file => file.path === rollbackResult.rollbackPath && file.status === "valid")).toBe(true);
  });

  it("revalidates a rollback candidate that changes after inspection before mutating the target", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const backupDirectory = join(directory, "backups");
    const fs = await import("node:fs/promises");
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('replacement');");
    const generation = await createSqliteBackupGeneration(source, backupDirectory, { prefix: "test" });
    const targetPath = join(directory, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    target.close();

    const manager = new SqliteRecoveryManager(backupDirectory, { prefix: "test" });
    const restored = await manager.restoreGeneration(generation.generationId, targetPath);
    const rollbackPath = restored.rollbackPath!;
    const inspected = await manager.inspect(targetPath);
    expect(inspected.rollbackFiles?.find(file => file.path === rollbackPath)).toMatchObject({
      status: "valid",
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/)
    });

    const targetBefore = await fs.readFile(targetPath);
    await fs.writeFile(rollbackPath, "replaced after inspection");
    await expect(manager.rollback(targetPath, rollbackPath)).rejects.toThrow();
    expect(await fs.readFile(targetPath)).toEqual(targetBefore);
    expect(await fs.readFile(rollbackPath, "utf8")).toBe("replaced after inspection");
    await expect(fs.access(targetPath + ".restore-journal.json")).rejects.toMatchObject({ code: "ENOENT" });

    const after = await manager.inspect(targetPath);
    expect(after.rollbackFiles?.find(file => file.path === rollbackPath)).toMatchObject({
      status: "invalid",
      sha256: null
    });
    source.close();
  });

  it("cleans an interrupted rollback manifest only after confirming no restore journal exists", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const targetPath = join(directory, "target.sqlite");
    const manifestTemp = join(directory, ".target.sqlite.rollback-manifest-00000000-0000-4000-8000-000000000000.tmp");
    const unrelated = join(directory, ".target.sqlite.rollback-manifest-not-a-uuid.tmp");
    const fs = await import("node:fs/promises");
    await fs.writeFile(manifestTemp, "orphan");
    await fs.writeFile(unrelated, "keep");
    const manager = new SqliteRecoveryManager(directory);
    const result = await manager.recover(targetPath);
    expect(result.status).toBe("nothing-to-recover");
    await expect(fs.access(manifestTemp)).rejects.toThrow();
    expect(await fs.readFile(unrelated, "utf8")).toBe("keep");
  });

  it("preserves an interrupted restore when target SQLite sidecars remain", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-sidecars-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";

    const rollback = new DatabaseSync(rollbackPath);
    rollback.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    rollback.close();
    const rollbackBytes = await fs.readFile(rollbackPath);
    await fs.writeFile(stagedPath, "staged replacement");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "a".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");
    const sidecarPath = targetPath + "-journal";
    await fs.writeFile(sidecarPath, "unresolved journal");
    const journalBytes = await fs.readFile(journalPath);
    const stagedBytes = await fs.readFile(stagedPath);

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath,
      reason: "Restore target has SQLite sidecar files; close all connections and resolve them before restoring."
    });
    expect(await fs.readFile(rollbackPath)).toEqual(rollbackBytes);
    expect(await fs.readFile(stagedPath)).toEqual(stagedBytes);
    expect(await fs.readFile(journalPath)).toEqual(journalBytes);
    await expect(fs.access(targetPath)).rejects.toMatchObject({ code: "ENOENT" });

    await fs.unlink(sidecarPath);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      rollbackPath: null,
      reason: null
    });
    const recovered = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(recovered.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { recovered.close(); }
  });

  it("can retry recovery after rollback-candidate validation fails and the candidate is repaired", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(rollbackPath, "temporarily-invalid-rollback");
    await fs.writeFile(stagedPath, "staged-replacement");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "a".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    const before = await Promise.all([fs.readFile(rollbackPath), fs.readFile(stagedPath), fs.readFile(journalPath)]);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath,
      reason: "The retained rollback candidate failed SQLite integrity validation; no files were changed."
    });
    const after = await Promise.all([fs.readFile(rollbackPath), fs.readFile(stagedPath), fs.readFile(journalPath)]);
    for (let index = 0; index < before.length; index++) expect(after[index]).toEqual(before[index]);
    await expect(fs.access(targetPath)).rejects.toThrow();

    await fs.unlink(rollbackPath);
    const repaired = new DatabaseSync(rollbackPath);
    repaired.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('repaired-original');");
    repaired.close();
    const repairedBytes = await fs.readFile(rollbackPath);
    const result = await manager.recover(targetPath);
    expect(result).toMatchObject({ status: "rolled-back", rollbackPath: null, reason: null });
    const recovered = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(recovered.prepare("SELECT value FROM sample").get()).toEqual({ value: "repaired-original" });
    } finally { recovered.close(); }
    expect(await fs.readFile(targetPath)).toEqual(repairedBytes);
    await expect(fs.access(rollbackPath)).rejects.toThrow();
    await expect(fs.access(journalPath)).rejects.toThrow();
    await expect(fs.access(stagedPath)).rejects.toThrow();
    await expect(manager.recover(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
    expect(await fs.readFile(targetPath)).toEqual(repairedBytes);
  });

  it("recovers after interruption between preserving the target and installing rollback", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const conflictPath = targetPath + ".recovery-conflict-" + randomUUID() + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";

    const rollback = new DatabaseSync(rollbackPath);
    rollback.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original-before-interruption');");
    rollback.close();
    const conflict = new DatabaseSync(conflictPath);
    conflict.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('unexpected-occupant');");
    conflict.close();
    const conflictBytes = await fs.readFile(conflictPath);
    await fs.writeFile(stagedPath, "interrupted staged replacement");
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest: {
        format: "shakeflake-sqlite-backup",
        formatVersion: 1,
        createdAt: "2026-12-20T00:00:00.000Z",
        pagesCopied: 1,
        sha256: "a".repeat(64)
      }
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      rollbackPath: null,
      reason: null
    });
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({
        value: "original-before-interruption"
      });
    } finally { restored.close(); }
    expect(await fs.readFile(conflictPath)).toEqual(conflictBytes);
    await expect(fs.access(rollbackPath)).rejects.toThrow();
    await expect(fs.access(stagedPath)).rejects.toThrow();
    await expect(fs.access(journalPath)).rejects.toThrow();

    const restoredBytes = await fs.readFile(targetPath);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
    expect(await fs.readFile(targetPath)).toEqual(restoredBytes);
    expect(await fs.readFile(conflictPath)).toEqual(conflictBytes);
  });

  it("rejects a symbolic link even when its name matches a rollback filename", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const actualPath = join(directory, "actual.sqlite");
    const database = new DatabaseSync(actualPath);
    database.exec("CREATE TABLE sample (value TEXT);");
    database.close();
    const targetPath = join(directory, "target.sqlite");
    const linkPath = targetPath + ".rollback-00000000-0000-4000-8000-000000000000.sqlite";
    const fs = await import("node:fs/promises");
    await fs.symlink(actualPath, linkPath);
    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.rollback(targetPath, linkPath)).rejects.toThrow(/regular file/);
    expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
  });

  it("rejects a rollback path that is not an exact target-bound generated file", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const manager = new SqliteRecoveryManager(directory);
    expect(() => manager.rollback(join(directory!, "target.sqlite"), join(directory!, "other.sqlite")))
      .toThrow(/exact rollback file/);
  });

  it("refuses to publish a restore over an existing journal and preserves it", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const backupDirectory = join(directory, "backups");
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('backup');");
    const generation = await createSqliteBackupGeneration(source, backupDirectory, { prefix: "test" });
    source.close();

    const targetPath = join(directory, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    target.close();
    const journalPath = targetPath + ".restore-journal.json";
    const journalBytes = '{"operator":"preserve-this-journal"}\\n';
    await fs.writeFile(journalPath, journalBytes);

    const manager = new SqliteRecoveryManager(backupDirectory, { prefix: "test" });
    await expect(manager.restoreGeneration(generation.generationId, targetPath))
      .rejects.toThrow(/unfinished restore journal/);
    expect(await fs.readFile(journalPath, "utf8")).toBe(journalBytes);

    const unchanged = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(unchanged.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { unchanged.close(); }
    const entries = await fs.readdir(directory);
    expect(entries.some(name => name.startsWith(".target.sqlite.restore-"))).toBe(false);
  });

  it("treats the final journal as authoritative when a phase-update temp file remains", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { createHash, randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const original = new DatabaseSync(rollbackPath);
    original.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    original.close();
    const staged = new DatabaseSync(stagedPath);
    staged.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('replacement');");
    staged.close();
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: createHash("sha256").update(await fs.readFile(stagedPath)).digest("hex")
    };
    const baseJournal = {
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      manifest
    };
    const journalPath = targetPath + ".restore-journal.json";
    const updateTempPath = journalPath + ".tmp-" + randomUUID();
    await fs.writeFile(journalPath, JSON.stringify({ ...baseJournal, phase: "prepared" }) + "\n");
    await fs.writeFile(updateTempPath, JSON.stringify({ ...baseJournal, phase: "previous-moved" }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({ status: "rolled-back" });
    const preserved = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(preserved.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { preserved.close(); }
    await expect(fs.access(journalPath)).rejects.toThrow();
    await expect(fs.access(stagedPath)).rejects.toThrow();
    await expect(fs.access(updateTempPath)).rejects.toThrow();
  });

  it("fails closed on a truncated restore journal and preserves every referenced artifact", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const targetPath = join(directory, "target.sqlite");
    const stagedPath = join(directory, ".target.sqlite.restore-12345678-1234-4234-8234-123456789abc.tmp");
    const rollbackPath = targetPath + ".rollback-12345678-1234-4234-8234-123456789abc.sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('preserve-target');");
    target.close();
    await fs.writeFile(stagedPath, "staged bytes");
    await fs.writeFile(rollbackPath, "rollback bytes");
    await fs.writeFile(journalPath, '{"format":"shakeflake-sqlite-restore-journal","version":1');

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null,
      reason: "Restore journal is unreadable."
    });

    expect(await fs.readFile(journalPath, "utf8")).toContain('"version":1');
    expect(await fs.readFile(stagedPath, "utf8")).toBe("staged bytes");
    expect(await fs.readFile(rollbackPath, "utf8")).toBe("rollback bytes");
    const preservedTarget = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(preservedTarget.prepare("SELECT value FROM sample").get()).toEqual({ value: "preserve-target" });
    } finally { preservedTarget.close(); }

    const before = await Promise.all([
      fs.readFile(journalPath), fs.readFile(stagedPath), fs.readFile(rollbackPath), fs.readFile(targetPath)
    ]);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null,
      reason: "Restore journal is unreadable."
    });
    const after = await Promise.all([
      fs.readFile(journalPath), fs.readFile(stagedPath), fs.readFile(rollbackPath), fs.readFile(targetPath)
    ]);
    for (let index = 0; index < before.length; index++) {
      expect(after[index]).toEqual(before[index]);
    }
  });

  it("rejects oversized restore journals without changing recovery artifacts", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const targetPath = join(directory, "target.sqlite");
    const stagedPath = join(directory, ".target.sqlite.restore-12345678-1234-4234-8234-123456789abc.tmp");
    const rollbackPath = targetPath + ".rollback-12345678-1234-4234-8234-123456789abc.sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(targetPath, "preserve-target");
    await fs.writeFile(stagedPath, "preserve-staged");
    await fs.writeFile(rollbackPath, "preserve-rollback");
    await fs.writeFile(journalPath, Buffer.alloc(64 * 1024 + 1, 0x20));

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null,
      reason: "Restore journal is unreadable."
    });
    await expect(manager.inspect(targetPath)).resolves.toMatchObject({
      restore: { status: "invalid", error: "Restore journal is unreadable." }
    });
    expect(await fs.readFile(journalPath)).toHaveLength(64 * 1024 + 1);
    expect(await fs.readFile(targetPath, "utf8")).toBe("preserve-target");
    expect(await fs.readFile(stagedPath, "utf8")).toBe("preserve-staged");
    expect(await fs.readFile(rollbackPath, "utf8")).toBe("preserve-rollback");
  });

  it("rejects restore journals containing invalid UTF-8 without changing recovery artifacts", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const targetPath = join(directory, "target.sqlite");
    const stagedPath = join(directory, ".target.sqlite.restore-12345678-1234-4234-8234-123456789abc.tmp");
    const rollbackPath = targetPath + ".rollback-12345678-1234-4234-8234-123456789abc.sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(targetPath, "preserve-target");
    await fs.writeFile(stagedPath, "preserve-staged");
    await fs.writeFile(rollbackPath, "preserve-rollback");
    const invalidUtf8 = Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xc3, 0x28, 0x7d]);
    await fs.writeFile(journalPath, invalidUtf8);

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null,
      reason: "Restore journal is unreadable."
    });
    await expect(manager.inspect(targetPath)).resolves.toMatchObject({
      restore: { status: "invalid", error: "Restore journal is unreadable." }
    });
    expect(await fs.readFile(journalPath)).toEqual(invalidUtf8);
    expect(await fs.readFile(targetPath, "utf8")).toBe("preserve-target");
    expect(await fs.readFile(stagedPath, "utf8")).toBe("preserve-staged");
    expect(await fs.readFile(rollbackPath, "utf8")).toBe("preserve-rollback");
  });

  it("rejects an impossible previous-moved phase when no previous target existed", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const targetPath = join(directory, "target.sqlite");
    const stagedPath = join(directory, ".target.sqlite.restore-12345678-1234-4234-8234-123456789abc.tmp");
    const rollbackPath = targetPath + ".rollback-12345678-1234-4234-8234-123456789abc.sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(targetPath, "preserve-target");
    await fs.writeFile(stagedPath, "preserve-staged");
    await fs.writeFile(rollbackPath, "preserve-rollback");
    const journal = {
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: false,
      phase: "previous-moved",
      manifest: {
        format: "shakeflake-sqlite-backup",
        formatVersion: 1,
        createdAt: "2026-12-20T00:00:00.000Z",
        pagesCopied: 1,
        sha256: "a".repeat(64)
      }
    };
    await fs.writeFile(journalPath, JSON.stringify(journal) + "\n");
    const artifactPaths = [targetPath, stagedPath, rollbackPath, journalPath];
    const before = await Promise.all(artifactPaths.map(path => fs.readFile(path)));

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null,
      reason: "Restore journal has an invalid format or target binding."
    });
    await expect(manager.inspect(targetPath)).resolves.toMatchObject({
      restore: { status: "invalid", error: "Restore journal has an invalid format or target binding." }
    });
    const after = await Promise.all(artifactPaths.map(path => fs.readFile(path)));
    for (let index = 0; index < before.length; index++) expect(after[index]).toEqual(before[index]);
  });

  it("recognizes an already-installed rollback after interruption before journal cleanup", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('already-installed');");
    target.close();
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "a".repeat(64)
    };
    await fs.writeFile(stagedPath, "orphaned staging bytes");
    await fs.writeFile(targetPath + ".restore-journal.json", JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      rollbackPath: null,
      reason: null
    });
    const recovered = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(recovered.prepare("SELECT value FROM sample").get()).toEqual({ value: "already-installed" });
    } finally { recovered.close(); }
    await expect(fs.access(targetPath + ".restore-journal.json")).rejects.toThrow();
    await expect(fs.access(stagedPath)).rejects.toThrow();

    const recoveredBytes = await fs.readFile(targetPath);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "nothing-to-recover",
      rollbackPath: null,
      reason: null
    });
    expect(await fs.readFile(targetPath)).toEqual(recoveredBytes);
    await expect(fs.access(rollbackPath)).rejects.toThrow();
    await expect(fs.access(targetPath + ".restore-journal.json")).rejects.toThrow();
  });

  it("preserves an unexpected target occupant before installing a validated recovery candidate", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { createHash, randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const source = new DatabaseSync(rollbackPath);
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('recoverable');");
    source.close();
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: createHash("sha256").update(await fs.readFile(rollbackPath)).digest("hex")
    };
    await fs.writeFile(targetPath, "unexpected target occupant");
    await fs.writeFile(stagedPath, "interrupted staging bytes");
    await fs.writeFile(targetPath + ".restore-journal.json", JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    const result = await manager.recover(targetPath);
    expect(result.status).toBe("rolled-back");
    const recovered = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(recovered.prepare("SELECT value FROM sample").get()).toEqual({ value: "recoverable" });
    } finally { recovered.close(); }

    const entries = await fs.readdir(directory);
    const preserved = entries.filter(name => name.startsWith("target.sqlite.recovery-conflict-"));
    expect(preserved).toHaveLength(1);
    const conflictPath = join(directory, preserved[0]!);
    const conflictBytes = await fs.readFile(conflictPath);
    const recoveredBytes = await fs.readFile(targetPath);
    const rollbackFiles = await manager.inspect(targetPath);
    expect(rollbackFiles.rollbackFiles).toHaveLength(0);

    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "nothing-to-recover",
      rollbackPath: null,
      reason: null
    });
    expect(await fs.readFile(conflictPath)).toEqual(conflictBytes);
    expect(await fs.readFile(targetPath)).toEqual(recoveredBytes);
    await expect(fs.access(targetPath + ".restore-journal.json")).rejects.toThrow();
    expect((await fs.readdir(directory)).filter(name => name.startsWith("target.sqlite.recovery-conflict-")))
      .toEqual([preserved[0]]);
  });


  it("recognizes an installed replacement when the installed phase update was not published", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { createHash, randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const original = new DatabaseSync(rollbackPath);
    original.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    original.close();
    const installed = new DatabaseSync(targetPath);
    installed.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('replacement');");
    installed.close();
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: createHash("sha256").update(await fs.readFile(targetPath)).digest("hex")
    };
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "completed",
      rollbackPath,
      reason: null
    });
    const recovered = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(recovered.prepare("SELECT value FROM sample").get()).toEqual({ value: "replacement" });
    } finally { recovered.close(); }
    const retained = new DatabaseSync(rollbackPath, { readOnly: true });
    try {
      expect(retained.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { retained.close(); }
    await expect(fs.access(journalPath)).rejects.toThrow();
    await expect(fs.access(stagedPath)).rejects.toThrow();

    const installedBytes = await fs.readFile(targetPath);
    const rollbackBytes = await fs.readFile(rollbackPath);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "nothing-to-recover",
      rollbackPath: null,
      reason: null
    });
    expect(await fs.readFile(targetPath)).toEqual(installedBytes);
    expect(await fs.readFile(rollbackPath)).toEqual(rollbackBytes);
    await expect(fs.access(journalPath)).rejects.toThrow();
  });


  it("cleans only exact restore temporaries after the journal commit boundary", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const manifestTempPath = join(directory, ".target.sqlite.rollback-manifest-" + token + ".tmp");
    const journalTempPath = targetPath + ".restore-journal.json.tmp-" + randomUUID();
    const unrelatedPath = join(directory, ".target.sqlite.restore-not-a-uuid.tmp");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('committed-install');");
    target.close();
    const rollbackPath = targetPath + ".rollback-" + randomUUID() + ".sqlite";
    const rollback = new DatabaseSync(rollbackPath);
    rollback.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('retained-original');");
    rollback.close();
    await Promise.all([
      fs.writeFile(stagedPath, "orphaned staged bytes"),
      fs.writeFile(manifestTempPath, "orphaned manifest bytes"),
      fs.writeFile(journalTempPath, "orphaned journal bytes"),
      fs.writeFile(unrelatedPath, "unrelated file")
    ]);
    const targetBytes = await fs.readFile(targetPath);
    const rollbackBytes = await fs.readFile(rollbackPath);

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "nothing-to-recover",
      rollbackPath: null,
      reason: null
    });
    for (const path of [stagedPath, manifestTempPath, journalTempPath]) {
      await expect(fs.access(path)).rejects.toThrow();
    }
    expect(await fs.readFile(unrelatedPath, "utf8")).toBe("unrelated file");
    expect(await fs.readFile(targetPath)).toEqual(targetBytes);
    expect(await fs.readFile(rollbackPath)).toEqual(rollbackBytes);
  });

  it("keeps the installed database and retained rollback when journal removal already completed", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const rollbackPath = targetPath + ".rollback-" + randomUUID() + ".sqlite";
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('installed');");
    target.close();
    const rollback = new DatabaseSync(rollbackPath);
    rollback.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    rollback.close();
    const orphanJournalTemp = targetPath + ".restore-journal.json.tmp-" + randomUUID();
    await fs.writeFile(orphanJournalTemp, JSON.stringify({ phase: "installed" }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "nothing-to-recover",
      rollbackPath: null,
      reason: null
    });
    const installed = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(installed.prepare("SELECT value FROM sample").get()).toEqual({ value: "installed" });
    } finally { installed.close(); }
    const retained = new DatabaseSync(rollbackPath, { readOnly: true });
    try {
      expect(retained.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
    } finally { retained.close(); }
    await expect(fs.access(orphanJournalTemp)).rejects.toThrow();
  });


  it("clears a prepared restore when no previous target existed and installation never began", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(stagedPath, "verified staging candidate");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "a".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: false,
      phase: "prepared",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      targetPath,
      rollbackPath: null,
      reason: null
    });
    await expect(fs.access(targetPath)).rejects.toThrow();
    await expect(fs.access(stagedPath)).rejects.toThrow();
    await expect(fs.access(rollbackPath)).rejects.toThrow();
    await expect(fs.access(journalPath)).rejects.toThrow();
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "nothing-to-recover"
    });
    await expect(fs.access(targetPath)).rejects.toThrow();
  });


  it("fails closed when neither the installed target nor a prior rollback candidate exists", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(stagedPath, "staged candidate");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "b".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");
    const before = await Promise.all([fs.readFile(stagedPath), fs.readFile(journalPath)]);

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      targetPath,
      rollbackPath: null,
      reason: "Neither the installed target nor a safe rollback state could be established."
    });
    const after = await Promise.all([fs.readFile(stagedPath), fs.readFile(journalPath)]);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual(before[1]);
    await expect(fs.access(targetPath)).rejects.toThrow();
    await expect(fs.access(rollbackPath)).rejects.toThrow();
  });


  it("fails closed when the restore journal path is a directory and preserves all artifacts", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original-target');");
    target.close();
    const rollback = new DatabaseSync(rollbackPath);
    rollback.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('rollback-candidate');");
    rollback.close();
    await fs.writeFile(stagedPath, "staged bytes");
    await fs.mkdir(journalPath);
    const journalMarker = join(journalPath, "preserve-me.txt");
    await fs.writeFile(journalMarker, "journal directory contents");
    const before = await Promise.all([
      fs.readFile(targetPath),
      fs.readFile(stagedPath),
      fs.readFile(rollbackPath),
      fs.readFile(journalMarker)
    ]);

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      targetPath,
      rollbackPath: null,
      reason: "Restore journal is unreadable."
    });
    const after = await Promise.all([
      fs.readFile(targetPath),
      fs.readFile(stagedPath),
      fs.readFile(rollbackPath),
      fs.readFile(journalMarker)
    ]);
    for (let index = 0; index < before.length; index++) {
      expect(after[index]).toEqual(before[index]);
    }
    expect((await fs.stat(journalPath)).isDirectory()).toBe(true);
  });


  it("preserves a valid original target when recovery finds the prepared phase before the target move", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original-before-move');");
    target.close();
    await fs.writeFile(stagedPath, "staged replacement");
    const targetBytes = await fs.readFile(targetPath);
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "c".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "prepared",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      targetPath,
      rollbackPath: null,
      reason: null
    });
    expect(await fs.readFile(targetPath)).toEqual(targetBytes);
    await expect(fs.access(stagedPath)).rejects.toThrow();
    await expect(fs.access(rollbackPath)).rejects.toThrow();
    await expect(fs.access(journalPath)).rejects.toThrow();
    await expect(manager.recover(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
    expect(await fs.readFile(targetPath)).toEqual(targetBytes);
  });

  it("preserves an invalid original target and prepared journal for manual intervention", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(targetPath, "invalid original target");
    await fs.writeFile(stagedPath, "staged replacement");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "d".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "prepared",
      manifest
    }) + "\n");
    const before = await Promise.all([fs.readFile(targetPath), fs.readFile(stagedPath), fs.readFile(journalPath)]);

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath: null,
      reason: "The original target is not a valid SQLite database; the prepared journal was preserved."
    });
    const after = await Promise.all([fs.readFile(targetPath), fs.readFile(stagedPath), fs.readFile(journalPath)]);
    for (let index = 0; index < before.length; index++) expect(after[index]).toEqual(before[index]);
    await expect(fs.access(rollbackPath)).rejects.toThrow();
  });


  it("recognizes an already-restored original target when the rollback rename completed before journal cleanup", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('restored-original');");
    target.close();
    const targetBytes = await fs.readFile(targetPath);
    await fs.writeFile(stagedPath, "staged replacement that was never installed");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "e".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      targetPath,
      rollbackPath: null,
      reason: null
    });
    expect(await fs.readFile(targetPath)).toEqual(targetBytes);
    await expect(fs.access(stagedPath)).rejects.toThrow();
    await expect(fs.access(rollbackPath)).rejects.toThrow();
    await expect(fs.access(journalPath)).rejects.toThrow();
    await expect(manager.recover(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
    expect(await fs.readFile(targetPath)).toEqual(targetBytes);
  });


  it("fails closed on a symlinked rollback candidate without changing recovery artifacts", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    const externalPath = join(directory, "external.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('unexpected-target');");
    target.close();
    const external = new DatabaseSync(externalPath);
    external.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('external-database');");
    external.close();
    await fs.symlink(externalPath, rollbackPath);
    await fs.writeFile(stagedPath, "staged replacement");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "f".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");
    const before = await Promise.all([
      fs.readFile(targetPath), fs.readFile(stagedPath), fs.readFile(journalPath)
    ]);

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      rollbackPath,
      reason: "Rollback candidate exists but is not a regular file; refusing to replace it."
    });
    const after = await Promise.all([
      fs.readFile(targetPath), fs.readFile(stagedPath), fs.readFile(journalPath)
    ]);
    for (let index = 0; index < before.length; index++) expect(after[index]).toEqual(before[index]);
    expect((await fs.lstat(rollbackPath)).isSymbolicLink()).toBe(true);
    expect(await fs.readlink(rollbackPath)).toBe(externalPath);
  });

  it("preserves a dangling target symlink as a conflict instead of treating the target as absent", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = randomUUID();
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    const missingTarget = join(directory, "missing-original.sqlite");
    const rollback = new DatabaseSync(rollbackPath);
    rollback.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('restored-original');");
    rollback.close();
    await fs.symlink(missingTarget, targetPath);
    await fs.writeFile(stagedPath, "staged replacement");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "1".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      targetPath,
      rollbackPath: null,
      reason: null
    });
    const restored = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "restored-original" });
    } finally { restored.close(); }
    const conflicts = (await fs.readdir(directory)).filter(name => name.startsWith("target.sqlite.recovery-conflict-"));
    expect(conflicts).toHaveLength(1);
    const conflictPath = join(directory, conflicts[0]!);
    expect((await fs.lstat(conflictPath)).isSymbolicLink()).toBe(true);
    expect(await fs.readlink(conflictPath)).toBe(missingTarget);
    await expect(fs.access(journalPath)).rejects.toThrow();
  });


  it("rejects generation restore while rotation owns the generation scope", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('backup');");
    const generation = await createSqliteBackupGeneration(source, directory, { prefix: "test" });
    source.close();

    const targetPath = join(directory, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('preserve');");
    target.close();
    const fs = await import("node:fs/promises");
    const before = await fs.readFile(targetPath);

    const lockPath = join(resolve(directory), ".test.rotation.lock");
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
      const manager = new SqliteRecoveryManager(directory, { prefix: "test" });
      await expect(manager.restoreGeneration(generation.generationId, targetPath))
        .rejects.toThrow(/conflicting Shakeflake filesystem operation lock/);
      expect(await fs.readFile(targetPath)).toEqual(before);
    } finally {
      release();
      await rotation;
    }
  });


  it("inventories recognized backup staging files without modifying them", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const backupDirectory = join(directory, "backups");
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('backup');");
    const generation = await createSqliteBackupGeneration(source, backupDirectory, { prefix: "managed" });
    source.close();

    const fs = await import("node:fs/promises");
    const databaseStagingPath = join(
      backupDirectory,
      "." + generation.generationId + ".sqlite.backup-92345678-1234-4234-8234-923456789abc.tmp"
    );
    const manifestStagingPath = generation.manifestPath + ".tmp-92345678-1234-4234-8234-923456789abc";
    const nonRegularPath = generation.manifestPath + ".tmp-a2345678-1234-4234-8234-923456789abc";
    const symlinkReferentPath = join(directory, "staging-symlink-referent.txt");
    const symlinkPath = generation.manifestPath + ".tmp-b2345678-1234-4234-8234-923456789abc";
    const syntheticGenerationId = "managed-20261224T123456789Z-82345678-1234-4234-8234-923456789abc";
    const absentPublishedStagingPath = join(
      backupDirectory,
      "." + syntheticGenerationId + ".sqlite.backup-82345678-1234-4234-8234-923456789abc.tmp"
    );
    const nonRegularPublishedManifestPath = join(backupDirectory, syntheticGenerationId + ".sqlite.manifest.json");
    const nonRegularPublishedStagingPath = nonRegularPublishedManifestPath + ".tmp-82345678-1234-4234-8234-923456789abc";
    await fs.writeFile(absentPublishedStagingPath, "staging without published destination");
    await fs.mkdir(nonRegularPublishedManifestPath);
    await fs.writeFile(nonRegularPublishedStagingPath, "staging beside non-regular destination");
    const databaseHardLinkPath = join(
      backupDirectory,
      "." + generation.generationId + ".sqlite.backup-c2345678-1234-4234-8234-923456789abc.tmp"
    );
    const manifestHardLinkPath = generation.manifestPath + ".tmp-c2345678-1234-4234-8234-923456789abc";
    const unrelatedPath = join(backupDirectory, ".unrelated.tmp");
    await fs.writeFile(databaseStagingPath, "partial sqlite staging bytes");
    await fs.writeFile(manifestStagingPath, "partial manifest staging bytes");
    await fs.link(generation.destinationPath, databaseHardLinkPath);
    await fs.link(generation.manifestPath, manifestHardLinkPath);
    await fs.mkdir(nonRegularPath);
    await fs.writeFile(symlinkReferentPath, "must not be followed or modified");
    await fs.symlink(symlinkReferentPath, symlinkPath);
    await fs.writeFile(unrelatedPath, "must not be included");
    const beforeDatabase = await fs.readFile(databaseStagingPath);
    const beforeManifest = await fs.readFile(manifestStagingPath);

    const manager = new SqliteRecoveryManager(backupDirectory, { prefix: "managed" });
    const snapshot = await manager.inspect();
    expect(snapshot.temporaryFiles).toHaveLength(8);
    expect(snapshot.temporaryFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "." + generation.generationId + ".sqlite.backup-92345678-1234-4234-8234-923456789abc.tmp",
        generationId: generation.generationId,
        path: databaseStagingPath,
        kind: "database-staging",
        status: "regular-file",
        publishedEntryRelation: "different-file",
        sizeBytes: beforeDatabase.byteLength,
        error: null
      }),
      expect.objectContaining({
        name: generation.generationId + ".sqlite.manifest.json.tmp-92345678-1234-4234-8234-923456789abc",
        generationId: generation.generationId,
        path: manifestStagingPath,
        kind: "manifest-staging",
        status: "regular-file",
        publishedEntryRelation: "different-file",
        sizeBytes: beforeManifest.byteLength,
        error: null
      }),
      expect.objectContaining({
        name: absentPublishedStagingPath.split(/[\\/]/).pop(),
        generationId: syntheticGenerationId,
        path: absentPublishedStagingPath,
        kind: "database-staging",
        status: "regular-file",
        publishedEntryRelation: "absent",
        error: null
      }),
      expect.objectContaining({
        name: nonRegularPublishedStagingPath.split(/[\\/]/).pop(),
        generationId: syntheticGenerationId,
        path: nonRegularPublishedStagingPath,
        kind: "manifest-staging",
        status: "regular-file",
        publishedEntryRelation: "non-regular",
        error: null
      }),
      expect.objectContaining({
        name: databaseHardLinkPath.split(/[\\/]/).pop(),
        generationId: generation.generationId,
        path: databaseHardLinkPath,
        kind: "database-staging",
        status: "regular-file",
        publishedEntryRelation: "same-file",
        error: null
      }),
      expect.objectContaining({
        name: manifestHardLinkPath.split(/[\\/]/).pop(),
        generationId: generation.generationId,
        path: manifestHardLinkPath,
        kind: "manifest-staging",
        status: "regular-file",
        publishedEntryRelation: "same-file",
        error: null
      }),
      expect.objectContaining({
        name: nonRegularPath.split(/[\\/]/).pop(),
        generationId: generation.generationId,
        path: nonRegularPath,
        kind: "manifest-staging",
        status: "non-regular",
        publishedEntryRelation: "unavailable",
        sizeBytes: null,
        error: "Temporary backup entry is not a regular file."
      }),
      expect.objectContaining({
        name: symlinkPath.split(/[\\/]/).pop(),
        generationId: generation.generationId,
        path: symlinkPath,
        kind: "manifest-staging",
        status: "non-regular",
        sizeBytes: null,
        error: "Temporary backup entry is not a regular file."
      })
    ]));
    expect(await fs.readFile(databaseStagingPath)).toEqual(beforeDatabase);
    expect(await fs.readFile(manifestStagingPath)).toEqual(beforeManifest);
    expect(await fs.readFile(unrelatedPath, "utf8")).toBe("must not be included");
    expect(await fs.readFile(symlinkReferentPath, "utf8")).toBe("must not be followed or modified");
  });

  it("reports an unknown size when a staging file exceeds safe integer precision", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const backupDirectory = join(directory, "backups");
    await (await import("node:fs/promises")).mkdir(backupDirectory);
    const generationId = "managed-20261224T123456789Z-82345678-1234-4234-8234-923456789abc";
    const stagingPath = join(
      backupDirectory,
      "." + generationId + ".sqlite.backup-92345678-1234-4234-8234-923456789abc.tmp"
    );
    const fs = await import("node:fs/promises");
    await fs.writeFile(stagingPath, "");

    // Simulate a filesystem reporting a size outside JavaScript's safe integer
    // range. Not every CI filesystem supports creating a file of that size.
    const originalLstat = fsPromises.lstat;
    const lstatSpy = vi.spyOn(fsPromises, "lstat").mockImplementation(async (path, options) => {
      const info = await originalLstat(path, options);
      if (String(path) !== stagingPath) return info;
      return new Proxy(info, {
        get(target, property, receiver) {
          return property === "size" ? BigInt(Number.MAX_SAFE_INTEGER) + 1n
            : Reflect.get(target, property, receiver);
        }
      }) as typeof info;
    });

    const manager = new SqliteRecoveryManager(backupDirectory, { prefix: "managed" });
    let snapshot;
    try {
      snapshot = await manager.inspect();
    } finally {
      lstatSpy.mockRestore();
    }
    expect(snapshot.temporaryFiles).toContainEqual(expect.objectContaining({
      path: stagingPath,
      status: "regular-file",
      sizeBytes: null,
      error: null
    }));
  });

  it("surfaces an interrupted-retention orphan manifest and refuses to restore it", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const backupDirectory = join(directory, "backups");
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('backup');");
    const generation = await createSqliteBackupGeneration(source, backupDirectory, { prefix: "managed" });
    source.close();

    const databasePath = join(backupDirectory, generation.generationId + ".sqlite");
    const manifestPath = databasePath + ".manifest.json";
    const fs = await import("node:fs/promises");
    await fs.unlink(databasePath);

    const manager = new SqliteRecoveryManager(backupDirectory, { prefix: "managed" });
    const snapshot = await manager.inspect();
    const orphan = snapshot.generations.find(item => item.generationId === generation.generationId);
    expect(orphan).toMatchObject({
      generationId: generation.generationId,
      status: "invalid",
      manifest: null,
      sizeBytes: null
    });
    expect(orphan?.error).toMatch(/database file is missing.*orphan manifest preserved/i);
    expect(await fs.readFile(manifestPath, "utf8")).toContain("shakeflake-sqlite-backup");

    const targetPath = join(directory, "target.sqlite");
    await expect(manager.restoreGeneration(generation.generationId, targetPath))
      .rejects.toThrow(/not verified/);
    await expect(fs.access(targetPath)).rejects.toThrow();
    expect(await fs.readFile(manifestPath, "utf8")).toContain("shakeflake-sqlite-backup");
  });


  it("releases the rotation lock when target-lock acquisition fails and keeps rollback sources unchanged", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const source = new DatabaseSync(":memory:");
    source.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('backup');");
    const generation = await createSqliteBackupGeneration(source, directory, { prefix: "test" });
    source.close();

    const targetPath = join(directory, "target.sqlite");
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    target.close();

    const manager = new SqliteRecoveryManager(directory, { prefix: "test" });
    const firstRestore = await manager.restoreGeneration(generation.generationId, targetPath);
    expect(firstRestore.rollbackPath).not.toBeNull();
    const rollbackPath = firstRestore.rollbackPath!;
    const fs = await import("node:fs/promises");
    const sourceBytes = await fs.readFile(rollbackPath);
    const targetBytes = await fs.readFile(targetPath);

    const targetLockPath = resolve(targetPath) + ".shakeflake-operation.lock";
    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>(resolveReady => { acquired = resolveReady; });
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });
    const targetLock = withSqliteFilesystemLock(targetLockPath, async () => {
      acquired();
      await gate;
    });
    try {
      await ready;
      await expect(manager.restoreGeneration(generation.generationId, targetPath))
        .rejects.toThrow(/conflicting Shakeflake filesystem operation lock/);
      await expect(manager.rollback(targetPath, rollbackPath))
        .rejects.toThrow(/conflicting Shakeflake filesystem operation lock/);
      await expect(manager.recover(targetPath))
        .rejects.toThrow(/conflicting Shakeflake filesystem operation lock/);
      expect(await fs.readFile(rollbackPath)).toEqual(sourceBytes);
      expect(await fs.readFile(targetPath)).toEqual(targetBytes);
    } finally {
      release();
      await targetLock;
    }

    // restoreGeneration acquires rotation -> target. A target-lock conflict
    // must unwind the outer rotation lock rather than strand the generation scope.
    await withSqliteFilesystemLock(join(resolve(directory), ".test.rotation.lock"), async () => {});
    expect(await fs.readFile(rollbackPath)).toEqual(sourceBytes);
    expect(await fs.readFile(targetPath)).toEqual(targetBytes);
  });


  it("retries after the rollback installation rename fails without losing either database", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    const fs = await import("node:fs/promises");

    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('unexpected-target');");
    target.close();
    const rollback = new DatabaseSync(rollbackPath);
    rollback.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original-database');");
    rollback.close();
    await fs.writeFile(stagedPath, "staged replacement");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "0".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const originalTargetBytes = await fs.readFile(targetPath);
    const originalRollbackBytes = await fs.readFile(rollbackPath);
    const originalRename = fsPromises.rename.bind(fsPromises);
    const renameSpy = vi.spyOn(fsPromises, "rename");
    renameSpy.mockImplementation(async (from, to) => {
      if (String(from) === rollbackPath && String(to) === targetPath) {
        const error = new Error("injected rollback installation failure") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
      return originalRename(from, to);
    });

    const manager = new SqliteRecoveryManager(directory);
    try {
      await expect(manager.recover(targetPath)).resolves.toMatchObject({
        status: "manual-intervention",
        rollbackPath,
        reason: expect.stringMatching(/previous target was preserved/)
      });
    } finally {
      renameSpy.mockRestore();
    }

    const entries = await fs.readdir(directory);
    const conflictNames = entries.filter(name => name.startsWith("target.sqlite.recovery-conflict-"));
    expect(conflictNames).toHaveLength(1);
    const conflictPath = join(directory, conflictNames[0]!);
    expect(await fs.readFile(conflictPath)).toEqual(originalTargetBytes);
    expect(await fs.readFile(rollbackPath)).toEqual(originalRollbackBytes);
    await expect(fs.access(targetPath)).rejects.toThrow();
    await expect(fs.access(journalPath)).resolves.toBeUndefined();

    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "rolled-back",
      targetPath,
      rollbackPath: null,
      reason: null
    });
    const recovered = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(recovered.prepare("SELECT value FROM sample").get()).toEqual({ value: "original-database" });
    } finally { recovered.close(); }
    expect(await fs.readFile(conflictPath)).toEqual(originalTargetBytes);
    await expect(fs.access(rollbackPath)).rejects.toThrow();
    await expect(fs.access(journalPath)).rejects.toThrow();
    await expect(manager.recover(targetPath)).resolves.toMatchObject({ status: "nothing-to-recover" });
  });


  it("assesses a prepared restore as recoverable only when the original target is a valid SQLite database", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('original');");
    target.close();
    await fs.writeFile(stagedPath, "staged replacement");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "a".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "prepared",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    const snapshot = await manager.inspect(targetPath);
    expect(snapshot.restore).toMatchObject({
      status: "valid",
      phase: "prepared",
      stagedExists: true,
      rollbackExists: false,
      recoveryAssessment: "recoverable"
    });
    expect(snapshot.restore?.recoveryAssessmentReason).toMatch(/existing target is a valid SQLite database/i);
    expect(await fs.readFile(journalPath, "utf8")).toContain("shakeflake-sqlite-restore-journal");
    expect(await fs.readFile(stagedPath, "utf8")).toBe("staged replacement");
  });

  it("assesses a corrupt rollback candidate as requiring manual intervention without mutating it", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(stagedPath, "staged replacement");
    await fs.writeFile(rollbackPath, "not a SQLite database");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "a".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    const snapshot = await manager.inspect(targetPath);
    expect(snapshot.restore).toMatchObject({
      status: "valid",
      phase: "previous-moved",
      stagedExists: true,
      rollbackExists: true,
      recoveryAssessment: "manual-intervention"
    });
    expect(snapshot.restore?.recoveryAssessmentReason).toMatch(/failed SQLite integrity validation/i);
    expect(await fs.readFile(rollbackPath, "utf8")).toBe("not a SQLite database");
    expect(await fs.readFile(journalPath, "utf8")).toContain("shakeflake-sqlite-restore-journal");
  });


  it("aligns inspection and recovery when a directory occupies the target but a valid rollback exists", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const { createHash } = await import("node:crypto");
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.mkdir(targetPath);
    await fs.writeFile(join(targetPath, "preserve.txt"), "unexpected occupant");
    const rollback = new DatabaseSync(rollbackPath);
    rollback.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('rollback-candidate');");
    rollback.close();
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: createHash("sha256").update(await fs.readFile(rollbackPath)).digest("hex")
    };
    await fs.writeFile(stagedPath, "interrupted staging bytes");
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "previous-moved",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    const before = await manager.inspect(targetPath);
    expect(before.restore).toMatchObject({
      status: "valid",
      recoveryAssessment: "recoverable",
      rollbackExists: true
    });
    const result = await manager.recover(targetPath);
    expect(result).toMatchObject({ status: "rolled-back", rollbackPath: null, reason: null });
    const recovered = new DatabaseSync(targetPath, { readOnly: true });
    try {
      expect(recovered.prepare("SELECT value FROM sample").get()).toEqual({ value: "rollback-candidate" });
    } finally { recovered.close(); }
    const entries = await fs.readdir(directory);
    const conflict = entries.find(name => name.startsWith("target.sqlite.recovery-conflict-"));
    expect(conflict).toBeDefined();
    expect(await fs.readFile(join(directory, conflict!, "preserve.txt"), "utf8")).toBe("unexpected occupant");
  });

  it("aligns inspection and recovery when an installed-phase target is corrupt and no rollback exists", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const fs = await import("node:fs/promises");
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    await fs.writeFile(targetPath, "corrupt installed target");
    const manifest = {
      format: "shakeflake-sqlite-backup",
      formatVersion: 1,
      createdAt: "2026-12-20T00:00:00.000Z",
      pagesCopied: 1,
      sha256: "a".repeat(64)
    };
    await fs.writeFile(journalPath, JSON.stringify({
      format: "shakeflake-sqlite-restore-journal",
      version: 1,
      targetPath,
      stagedPath,
      rollbackPath,
      hadPreviousTarget: true,
      phase: "installed",
      manifest
    }) + "\n");

    const manager = new SqliteRecoveryManager(directory);
    const before = await manager.inspect(targetPath);
    expect(before.restore).toMatchObject({
      status: "valid",
      phase: "installed",
      recoveryAssessment: "manual-intervention"
    });
    await expect(manager.recover(targetPath)).resolves.toMatchObject({
      status: "manual-intervention",
      reason: "Neither the installed target nor a safe rollback state could be established."
    });
    expect(await fs.readFile(targetPath, "utf8")).toBe("corrupt installed target");
    expect(await fs.readFile(journalPath, "utf8")).toContain("shakeflake-sqlite-restore-journal");
  });

});
