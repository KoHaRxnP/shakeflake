import { backup, DatabaseSync } from "node:sqlite";

export interface SqliteBackupResult {
  readonly destinationPath: string;
  readonly pagesCopied: number;
  readonly integrity: "ok";
}

/**
 * Create a consistent SQLite online backup and verify its integrity before
 * reporting success. The destination is overwritten by Node's SQLite backup API.
 *
 * This does not encrypt, authenticate, retain, or off-site the backup.
 */
export async function backupSqliteDatabase(
  source: DatabaseSync,
  destinationPath: string
): Promise<SqliteBackupResult> {
  if (typeof destinationPath !== "string" || !destinationPath.trim()) {
    throw new TypeError("destinationPath must be a non-empty path.");
  }
  const pagesCopied = await backup(source, destinationPath);
  if (!Number.isSafeInteger(pagesCopied) || pagesCopied < 0) {
    throw new Error("SQLite backup returned an invalid page count.");
  }

  const verification = new DatabaseSync(destinationPath, { readOnly: true });
  try {
    const rows = verification.prepare("PRAGMA quick_check(1)").all() as Array<{
      readonly quick_check?: unknown;
    }>;
    if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
      throw new Error("SQLite backup failed its integrity check.");
    }
  } finally {
    verification.close();
  }

  return Object.freeze({
    destinationPath,
    pagesCopied,
    integrity: "ok"
  });
}
