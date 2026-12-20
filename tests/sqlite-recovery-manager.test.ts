import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SqliteRecoveryManager,
  withSqliteFilesystemLock
} from "../packages/audit-store/src/index.js";

describe("SQLite recovery manager diagnostics", () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("reports rotation and target lock metadata without changing either lock", async () => {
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
      const snapshot = await manager.inspect(targetPath);

      expect(snapshot.locks.rotation.status).toBe("valid");
      expect(snapshot.locks.target?.status).toBe("valid");
      expect(snapshot.locks.rotation.status === "valid"
        ? snapshot.locks.rotation.owner.token
        : null).toMatch(/^[0-9a-f-]{36}$/i);
      expect(snapshot.locks.target?.status === "valid"
        ? snapshot.locks.target.owner.token
        : null).toMatch(/^[0-9a-f-]{36}$/i);
      expect(snapshot.restore?.status).toBe("none");

      releaseRotation();
      releaseTarget();
      await Promise.all([rotation, target]);

      const afterRelease = await manager.inspect(targetPath);
      expect(afterRelease.locks.rotation.status).toBe("missing");
      expect(afterRelease.locks.target?.status).toBe("missing");
    } finally {
      releaseRotation();
      releaseTarget();
      await Promise.allSettled([rotation, target]);
    }
  });

  it("rejects an empty target path instead of silently omitting target diagnostics", async () => {
    directory = await mkdtemp(join(tmpdir(), "shakeflake-recovery-manager-"));
    const manager = new SqliteRecoveryManager(directory);
    await expect(manager.inspect(" ")).rejects.toThrow(/targetPath/);
  });
});
