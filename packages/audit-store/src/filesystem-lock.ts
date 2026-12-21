import { randomUUID } from "node:crypto";
import { access, lstat, mkdir, open, readFile, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export interface SqliteFilesystemLockOwner {
  readonly format: "shakeflake-filesystem-lock";
  readonly version: 1;
  readonly token: string;
  readonly pid: number;
  readonly createdAt: string;
}

export class SqliteFilesystemLockError extends Error {
  readonly lockPath: string;
  constructor(lockPath: string) {
    super("A conflicting Shakeflake filesystem operation lock already exists: " + lockPath);
    this.name = "SqliteFilesystemLockError";
    this.lockPath = lockPath;
  }
}

async function syncDirectory(path: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, "r");
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (["EINVAL", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(String(code))
      || (process.platform === "win32" && code === "EPERM")) return;
    throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * Run one operation under an exclusive, fail-fast directory lock.
 * Lock acquisition uses atomic mkdir and is suitable for cooperating processes
 * sharing a local filesystem. Stale locks are deliberately never stolen:
 * operators must inspect the owner and remove a lock only after confirming
 * that its process is no longer active. Network filesystem semantics vary.
 */
export type SqliteFilesystemLockInspection =
  | { readonly status: "missing"; readonly lockPath: string }
  | { readonly status: "valid"; readonly lockPath: string; readonly owner: SqliteFilesystemLockOwner }
  | { readonly status: "incomplete" | "malformed" | "unreadable"; readonly lockPath: string };

/**
 * Inspect lock metadata without attempting to infer whether its PID is alive.
 * PID liveness is not a safe stale-lock test because PIDs can be reused and
 * process namespaces differ in containers.
 */
export async function inspectSqliteFilesystemLock(
  lockPath: string
): Promise<SqliteFilesystemLockInspection> {
  if (typeof lockPath !== "string" || !lockPath.trim()) {
    throw new TypeError("lockPath must be a non-empty path.");
  }
  const absoluteLockPath = resolve(lockPath);
  let directoryStat;
  try {
    directoryStat = await lstat(absoluteLockPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return Object.freeze({ status: "missing", lockPath: absoluteLockPath });
    return Object.freeze({ status: "unreadable", lockPath: absoluteLockPath });
  }
  if (!directoryStat.isDirectory()) {
    return Object.freeze({ status: "malformed", lockPath: absoluteLockPath });
  }

  const ownerPath = resolve(absoluteLockPath, "owner.json");
  let ownerEntry;
  try {
    ownerEntry = await lstat(ownerPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return Object.freeze({ status: "incomplete", lockPath: absoluteLockPath });
    return Object.freeze({ status: "unreadable", lockPath: absoluteLockPath });
  }
  if (!ownerEntry.isFile()) {
    return Object.freeze({ status: "malformed", lockPath: absoluteLockPath });
  }

  let raw: string;
  const handle = await open(ownerPath, "r").catch(() => null);
  if (!handle) return Object.freeze({ status: "unreadable", lockPath: absoluteLockPath });
  try {
    const opened = await handle.stat({ bigint: true });
    const currentEntry = await lstat(ownerPath, { bigint: true });
    if (!opened.isFile() || !currentEntry.isFile()
      || opened.dev !== ownerEntry.dev || opened.ino !== ownerEntry.ino
      || currentEntry.dev !== ownerEntry.dev || currentEntry.ino !== ownerEntry.ino) {
      return Object.freeze({ status: "unreadable", lockPath: absoluteLockPath });
    }
    raw = await handle.readFile("utf8");
    const after = await handle.stat({ bigint: true });
    const finalEntry = await lstat(ownerPath, { bigint: true });
    if (after.dev !== opened.dev || after.ino !== opened.ino
      || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs
      || after.ctimeNs !== opened.ctimeNs
      || !finalEntry.isFile() || finalEntry.dev !== opened.dev || finalEntry.ino !== opened.ino) {
      return Object.freeze({ status: "unreadable", lockPath: absoluteLockPath });
    }
  } catch {
    return Object.freeze({ status: "unreadable", lockPath: absoluteLockPath });
  } finally {
    await handle.close();
  }

  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { return Object.freeze({ status: "malformed", lockPath: absoluteLockPath }); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return Object.freeze({ status: "malformed", lockPath: absoluteLockPath });
  }
  const owner = value as Record<string, unknown>;
  if (Object.keys(owner).sort().join(",") !== "createdAt,format,pid,token,version"
    || owner.format !== "shakeflake-filesystem-lock"
    || owner.version !== 1
    || typeof owner.token !== "string" || !/^[0-9a-f-]{36}$/i.test(owner.token)
    || !Number.isSafeInteger(owner.pid) || (owner.pid as number) < 1
    || typeof owner.createdAt !== "string" || !Number.isFinite(Date.parse(owner.createdAt))) {
    return Object.freeze({ status: "malformed", lockPath: absoluteLockPath });
  }
  return Object.freeze({
    status: "valid",
    lockPath: absoluteLockPath,
    owner: Object.freeze({
      format: "shakeflake-filesystem-lock",
      version: 1,
      token: owner.token,
      pid: owner.pid as number,
      createdAt: owner.createdAt
    })
  });
}

/**
 * Run one operation under an exclusive, fail-fast directory lock.
 * Stale locks are never stolen. Inspect metadata with inspectSqliteFilesystemLock
 * and require out-of-band operator confirmation before manually removing one.
 */
export async function withSqliteFilesystemLock<T>(
  lockPath: string,
  operation: () => Promise<T>
): Promise<T> {
  if (typeof lockPath !== "string" || !lockPath.trim()) {
    throw new TypeError("lockPath must be a non-empty path.");
  }
  if (typeof operation !== "function") throw new TypeError("operation must be a function.");

  const absoluteLockPath = resolve(lockPath);
  const parent = dirname(absoluteLockPath);
  await mkdir(parent, { recursive: true });
  try {
    await mkdir(absoluteLockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new SqliteFilesystemLockError(absoluteLockPath);
    }
    throw error;
  }

  const owner: SqliteFilesystemLockOwner = Object.freeze({
    format: "shakeflake-filesystem-lock",
    version: 1,
    token: randomUUID(),
    pid: process.pid,
    createdAt: new Date().toISOString()
  });
  const ownerPath = resolve(absoluteLockPath, "owner.json");
  let acquired = false;
  let result: T | undefined;
  let operationError: unknown;
  try {
    const handle = await open(ownerPath, "wx");
    try {
      await handle.writeFile(JSON.stringify(owner) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(absoluteLockPath);
    await syncDirectory(parent);
    acquired = true;
    try { result = await operation(); }
    catch (error) { operationError = error; }
  } catch (error) {
    operationError = error;
  }

  let releaseError: unknown;
  try {
    if (acquired) {
      const raw = await readFile(ownerPath, "utf8");
      let current: unknown;
      try { current = JSON.parse(raw); }
      catch { throw new Error("Filesystem lock owner record became unreadable; lock was preserved."); }
      if (typeof current !== "object" || current === null
        || (current as Record<string, unknown>).token !== owner.token) {
        throw new Error("Filesystem lock ownership changed; lock was preserved.");
      }
      await unlink(ownerPath);
      await rmdir(absoluteLockPath);
      await syncDirectory(parent);
    } else {
      // Only remove the directory if it is still empty or contains our owner file.
      try {
        const raw = await readFile(ownerPath, "utf8");
        const current: unknown = JSON.parse(raw);
        if (typeof current === "object" && current !== null
          && (current as Record<string, unknown>).token === owner.token) {
          await unlink(ownerPath);
        }
      } catch { /* preserve incomplete or unexpected lock state */ }
      try { await rmdir(absoluteLockPath); } catch { /* preserve unexpected occupants */ }
    }
  } catch (error) {
    releaseError = error;
  }

  if (operationError !== undefined && releaseError !== undefined) {
    throw new AggregateError([operationError, releaseError], "Filesystem lock operation and release both failed.");
  }
  if (operationError !== undefined) throw operationError;
  if (releaseError !== undefined) throw releaseError;
  return result as T;
}


export type SqliteFilesystemLockReleaseResult =
  | { readonly status: "missing"; readonly lockPath: string }
  | { readonly status: "released"; readonly lockPath: string }
  | { readonly status: "changed"; readonly lockPath: string }
  | { readonly status: "manual-intervention"; readonly lockPath: string; readonly quarantinePath: string };

/**
 * Release a stale lock only after an operator has independently confirmed that
 * its all cooperating processes that may access this lock path are stopped. The confirmation is an attestation, not a PID
 * liveness check. The expected token is an optimistic concurrency guard.
 *
 * The lock directory is first atomically renamed to a unique quarantine path.
 * Its owner token and directory contents are checked again before removal.
 * Unexpected state is preserved for manual inspection.
 */
export async function releaseStaleSqliteFilesystemLock(options: {
  readonly lockPath: string;
  readonly expectedOwnerToken: string;
  readonly confirmation: "all-cooperating-processes-confirmed-stopped";
}): Promise<SqliteFilesystemLockReleaseResult> {
  const { lockPath, expectedOwnerToken, confirmation } = options;
  if (typeof lockPath !== "string" || !lockPath.trim()) {
    throw new TypeError("lockPath must be a non-empty path.");
  }
  if (typeof expectedOwnerToken !== "string" || !/^[0-9a-f-]{36}$/i.test(expectedOwnerToken)) {
    throw new TypeError("expectedOwnerToken must be a UUID lock token.");
  }
  if (confirmation !== "all-cooperating-processes-confirmed-stopped") {
    throw new TypeError("Explicit confirmation that all cooperating processes that may access this lock path are stopped is required.");
  }

  const absoluteLockPath = resolve(lockPath);
  const initial = await inspectSqliteFilesystemLock(absoluteLockPath);
  if (initial.status === "missing") {
    return Object.freeze({ status: "missing", lockPath: absoluteLockPath });
  }
  if (initial.status !== "valid" || initial.owner.token !== expectedOwnerToken) {
    return Object.freeze({ status: "changed", lockPath: absoluteLockPath });
  }

  const quarantinePath = absoluteLockPath + ".stale-" + randomUUID();
  try {
    await rename(absoluteLockPath, quarantinePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return Object.freeze({ status: "missing", lockPath: absoluteLockPath });
    }
    if ((error as NodeJS.ErrnoException).code === "EEXIST"
      || (error as NodeJS.ErrnoException).code === "ENOTEMPTY") {
      return Object.freeze({ status: "changed", lockPath: absoluteLockPath });
    }
    throw error;
  }

  const quarantineInspection = await inspectSqliteFilesystemLock(quarantinePath);
  let entries: string[];
  try { entries = await readdir(quarantinePath); }
  catch {
    return Object.freeze({
      status: "manual-intervention", lockPath: absoluteLockPath, quarantinePath
    });
  }

  if (quarantineInspection.status !== "valid"
    || quarantineInspection.owner.token !== expectedOwnerToken
    || entries.length !== 1 || entries[0] !== "owner.json") {
    try {
      await access(absoluteLockPath);
      return Object.freeze({
        status: "manual-intervention", lockPath: absoluteLockPath, quarantinePath
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return Object.freeze({
          status: "manual-intervention", lockPath: absoluteLockPath, quarantinePath
        });
      }
    }
    try {
      await rename(quarantinePath, absoluteLockPath);
      return Object.freeze({ status: "changed", lockPath: absoluteLockPath });
    } catch {
      return Object.freeze({
        status: "manual-intervention", lockPath: absoluteLockPath, quarantinePath
      });
    }
  }

  await unlink(resolve(quarantinePath, "owner.json"));
  try {
    await rmdir(quarantinePath);
  } catch {
    return Object.freeze({
      status: "manual-intervention", lockPath: absoluteLockPath, quarantinePath
    });
  }
  await syncDirectory(dirname(absoluteLockPath));
  return Object.freeze({ status: "released", lockPath: absoluteLockPath });
}
