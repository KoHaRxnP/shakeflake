import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rmdir, unlink } from "node:fs/promises";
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

    return await operation();
  } finally {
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
      // A partially created lock is retained if cleanup cannot be proven safe.
      try { await unlink(ownerPath); } catch { /* no owner file may have been created */ }
      try { await rmdir(absoluteLockPath); } catch { /* preserve unexpected occupants */ }
    }
  }
}
