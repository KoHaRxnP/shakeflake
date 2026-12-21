import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inspectSqliteFilesystemLock,
  releaseStaleSqliteFilesystemLock,
  withSqliteFilesystemLock
} from "../packages/audit-store/src/filesystem-lock.js";

const directories: string[] = [];
function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), "shakeflake-lock-"));
  directories.push(path);
  return path;
}
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function writeOwner(lockPath: string, token = "12345678-1234-4234-8234-123456789abc"): string {
  mkdirSync(lockPath);
  writeFileSync(join(lockPath, "owner.json"), JSON.stringify({
    format: "shakeflake-filesystem-lock",
    version: 1,
    token,
    pid: 12345,
    createdAt: "2026-12-20T00:00:00.000Z"
  }) + "\n");
  return token;
}

describe("SQLite filesystem lock inspection and stale release", () => {
  it("reports a missing lock without mutation", async () => {
    const lockPath = join(temporaryDirectory(), "operation.lock");
    await expect(inspectSqliteFilesystemLock(lockPath)).resolves.toMatchObject({ status: "missing" });
    await expect(releaseStaleSqliteFilesystemLock({
      lockPath,
      expectedOwnerToken: "12345678-1234-4234-8234-123456789abc",
      confirmation: "all-cooperating-processes-confirmed-stopped"
    })).resolves.toMatchObject({ status: "missing" });
  });

  it("does not release a lock when the expected owner token differs", async () => {
    const lockPath = join(temporaryDirectory(), "operation.lock");
    const token = writeOwner(lockPath);
    await expect(releaseStaleSqliteFilesystemLock({
      lockPath,
      expectedOwnerToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      confirmation: "all-cooperating-processes-confirmed-stopped"
    })).resolves.toMatchObject({ status: "changed" });
    expect(existsSync(join(lockPath, "owner.json"))).toBe(true);
    expect((await inspectSqliteFilesystemLock(lockPath)).status).toBe("valid");
    expect(token).toBe("12345678-1234-4234-8234-123456789abc");
  });

  it("releases only the exact inspected owner after explicit operator attestation", async () => {
    const lockPath = join(temporaryDirectory(), "operation.lock");
    const token = writeOwner(lockPath);
    await expect(releaseStaleSqliteFilesystemLock({
      lockPath,
      expectedOwnerToken: token,
      confirmation: "all-cooperating-processes-confirmed-stopped"
    })).resolves.toMatchObject({ status: "released" });
    expect(existsSync(lockPath)).toBe(false);
    await expect(inspectSqliteFilesystemLock(lockPath)).resolves.toMatchObject({ status: "missing" });
  });

  it("preserves unexpected directory contents and restores the lock path", async () => {
    const lockPath = join(temporaryDirectory(), "operation.lock");
    const token = writeOwner(lockPath);
    writeFileSync(join(lockPath, "unexpected.txt"), "preserve");
    await expect(releaseStaleSqliteFilesystemLock({
      lockPath,
      expectedOwnerToken: token,
      confirmation: "all-cooperating-processes-confirmed-stopped"
    })).resolves.toMatchObject({ status: "changed" });
    expect(readFileSync(join(lockPath, "unexpected.txt"), "utf8")).toBe("preserve");
    expect(existsSync(join(lockPath, "owner.json"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("rejects a symlinked owner record without reading its target", async () => {
    const directory = temporaryDirectory();
    const lockPath = join(directory, "operation.lock");
    mkdirSync(lockPath);
    const externalOwner = join(directory, "external-owner.json");
    writeFileSync(externalOwner, JSON.stringify({
      format: "shakeflake-filesystem-lock",
      version: 1,
      token: "12345678-1234-4234-8234-123456789abc",
      pid: 12345,
      createdAt: "2026-12-20T00:00:00.000Z"
    }));
    symlinkSync(externalOwner, join(lockPath, "owner.json"));
    await expect(inspectSqliteFilesystemLock(lockPath)).resolves.toMatchObject({ status: "malformed" });
    await expect(releaseStaleSqliteFilesystemLock({
      lockPath,
      expectedOwnerToken: "12345678-1234-4234-8234-123456789abc",
      confirmation: "all-cooperating-processes-confirmed-stopped"
    })).resolves.toMatchObject({ status: "changed" });
    expect(existsSync(externalOwner)).toBe(true);
    expect(existsSync(join(lockPath, "owner.json"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("rejects a symlinked lock directory", async () => {
    const directory = temporaryDirectory();
    const realLock = join(directory, "real.lock");
    const linkedLock = join(directory, "linked.lock");
    writeOwner(realLock);
    symlinkSync(realLock, linkedLock, "dir");
    await expect(inspectSqliteFilesystemLock(linkedLock)).resolves.toMatchObject({ status: "malformed" });
    await expect(releaseStaleSqliteFilesystemLock({
      lockPath: linkedLock,
      expectedOwnerToken: "12345678-1234-4234-8234-123456789abc",
      confirmation: "all-cooperating-processes-confirmed-stopped"
    })).resolves.toMatchObject({ status: "changed" });
    expect(existsSync(join(realLock, "owner.json"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("preserves a substituted owner symlink when releasing an active lock", async () => {
    const directory = temporaryDirectory();
    const lockPath = join(directory, "operation.lock");
    const externalOwner = join(directory, "external-owner.json");
    writeFileSync(externalOwner, JSON.stringify({
      format: "shakeflake-filesystem-lock",
      version: 1,
      token: "12345678-1234-4234-8234-123456789abc",
      pid: 12345,
      createdAt: "2026-12-20T00:00:00.000Z"
    }));
    await expect(withSqliteFilesystemLock(lockPath, async () => {
      rmSync(join(lockPath, "owner.json"));
      symlinkSync(externalOwner, join(lockPath, "owner.json"));
    })).rejects.toThrow(/ownership changed|unreadable/);
    expect(existsSync(externalOwner)).toBe(true);
    expect(existsSync(join(lockPath, "owner.json"))).toBe(true);
  });

  it("continues to release a normally owned lock through the lock helper", async () => {
    const lockPath = join(temporaryDirectory(), "operation.lock");
    await expect(withSqliteFilesystemLock(lockPath, async () => "ok")).resolves.toBe("ok");
    expect(existsSync(lockPath)).toBe(false);
  });
});
