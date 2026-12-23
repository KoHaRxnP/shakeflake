import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backupSqliteDatabase, createSqliteBackupGeneration, inspectSqliteFilesystemLock, SqliteFilesystemLockError, withSqliteFilesystemLock, HttpExternalAuditHeadCas, inspectSqliteBackupRestoreState, listSqliteBackupGenerations, recoverSqliteBackupRestore, restoreSqliteBackup, SqliteHttpAuditHeadService, SqliteRecoveryManager, verifySqliteBackup } from "../packages/audit-store/src/index.js";

const databases: DatabaseSync[] = [];
function setup() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  const service = new SqliteHttpAuditHeadService(db, {
    authorize: (request, _logId, _action) => {
      const principalId = request.headers.get("x-principal");
      if (!principalId) return { status: "unauthenticated" as const };
      if (request.headers.get("x-deny") === "true") return { status: "forbidden" as const };
      return { status: "authorized" as const, principalId };
    }
  });
  return { db, service };
}
function head(logId: string, entryCount: number, a: string, b: string) {
  return { logId, entryCount, checkpointHeadDigest: a.repeat(64), receiptHeadDigest: b.repeat(64) };
}
function request(logId: string, method = "GET", principal = "operator", body?: unknown, idempotencyKey?: string) {
  const headers = new Headers({ "x-principal": principal });
  if (body !== undefined) headers.set("content-type", "application/json");
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
  const suffix = method === "POST" ? "/compare-and-swap" : "";
  return new Request("https://audit.example.test/v1/audit-heads/" + encodeURIComponent(logId) + suffix, {
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}
const key = (n: string) => n.repeat(64);

afterEach(() => {
  for (const db of databases.splice(0)) {
    try { db.close(); } catch { /* a test may already have closed the connection */ }
  }
});

describe("SqliteHttpAuditHeadService", () => {
  it("integrates with the HTTP client adapter through the Fetch handler", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    const service = new SqliteHttpAuditHeadService(db, {
      authorize: request => request.headers.get("authorization") === "Bearer integration-token"
        ? { status: "authorized", principalId: "integration-client" }
        : { status: "unauthenticated" }
    });
    const client = new HttpExternalAuditHeadCas("https://audit.example.test", {
      getAccessToken: () => "integration-token",
      fetch: async (input, init) => service.handle(new Request(input, init))
    });
    const genesis = head("http-integration", 1, "a", "b");
    expect(await client.read(genesis.logId)).toBeNull();
    await expect(client.compareAndSwap(genesis.logId, null, genesis)).resolves.toBe(true);
    await expect(client.read(genesis.logId)).resolves.toEqual(genesis);
    await expect(client.compareAndSwap(genesis.logId, null, head(genesis.logId, 1, "c", "d"))).resolves.toBe(false);
  });

  it("persists a successful CAS and its idempotent result atomically", async () => {
    const { db, service } = setup();
    const first = head("persisted", 1, "a", "b");
    const payload = { expected: null, replacement: first };
    expect((await service.handle(request("persisted", "POST", "alice", payload, key("1")))).status).toBe(204);
    expect((await service.handle(request("persisted"))).status).toBe(200);
    expect((await service.handle(request("persisted", "POST", "alice", payload, key("1")))).status).toBe(204);
    expect(db.prepare("SELECT COUNT(*) AS count FROM shakeflake_http_audit_idempotency").get()).toMatchObject({ count: 1 });
  });

  it("serializes concurrent writers so only one request advances a predecessor", async () => {
    const { service } = setup();
    const expected = head("concurrent-http", 1, "a", "b");
    await service.handle(request("concurrent-http", "POST", "alice", {
      expected: null, replacement: expected
    }, key("a")));
    const candidates = [
      { expected, replacement: head("concurrent-http", 2, "c", "d") },
      { expected, replacement: head("concurrent-http", 2, "e", "f") }
    ];
    const responses = await Promise.all(candidates.map((candidate, index) =>
      service.handle(request("concurrent-http", "POST", "alice", candidate, key(index === 0 ? "b" : "c")))
    ));
    expect(responses.map(response => response.status).sort()).toEqual([204, 409]);
    expect(await (await service.handle(request("concurrent-http"))).json()).toMatchObject({
      head: expect.objectContaining({ entryCount: 2 })
    });
  });

  it("coordinates competing writers through two independent SQLite connections", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-http-multiprocess-"));
    const path = join(directory, "audit.sqlite");
    let firstDb: DatabaseSync | undefined;
    let secondDb: DatabaseSync | undefined;
    try {
      firstDb = new DatabaseSync(path);
      secondDb = new DatabaseSync(path);
      const options = {
        authorize: () => ({ status: "authorized" as const, principalId: "shared-client" }),
        busyTimeoutMs: 10_000
      };
      const firstService = new SqliteHttpAuditHeadService(firstDb, options);
      const secondService = new SqliteHttpAuditHeadService(secondDb, options);
      const genesis = head("two-connections", 1, "a", "b");
      expect((await firstService.handle(request("two-connections", "POST", "alice", {
        expected: null, replacement: genesis
      }, key("d")))).status).toBe(204);

      const candidates = [
        { expected: genesis, replacement: head("two-connections", 2, "c", "d") },
        { expected: genesis, replacement: head("two-connections", 2, "e", "f") }
      ];
      const responses = await Promise.all([
        firstService.handle(request("two-connections", "POST", "alice", candidates[0], key("e"))),
        secondService.handle(request("two-connections", "POST", "alice", candidates[1], key("f")))
      ]);
      expect(responses.map(response => response.status).sort()).toEqual([204, 409]);
      expect((await firstService.handle(request("two-connections"))).status).toBe(200);
    } finally {
      firstDb?.close();
      secondDb?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });


  it("recovers atomically after a writer process is killed mid-transaction", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-http-crash-"));
    const path = join(directory, "audit.sqlite");
    const script = String.raw`
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA synchronous = FULL");
      db.exec("CREATE TABLE IF NOT EXISTS shakeflake_http_audit_heads (log_id TEXT PRIMARY KEY, entry_count INTEGER NOT NULL, checkpoint_head_digest TEXT NOT NULL, receipt_head_digest TEXT NOT NULL, updated_at TEXT NOT NULL)");
      db.exec("CREATE TABLE IF NOT EXISTS shakeflake_http_audit_idempotency (principal_id TEXT NOT NULL, log_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, body_digest TEXT NOT NULL, response_status INTEGER NOT NULL, response_body TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (principal_id, log_id, idempotency_key))");
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO shakeflake_http_audit_heads VALUES (?, ?, ?, ?, ?)").run("crash-window", 1, "a".repeat(64), "b".repeat(64), new Date().toISOString());
      process.stdout.write("transaction-open\\n");
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ["-e", script, path], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let output = "";
        const timeout = setTimeout(() => reject(new Error("child did not open transaction")), 10_000);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", chunk => {
          output += chunk;
          if (output.includes("transaction-open")) {
            clearTimeout(timeout);
            resolve();
          }
        });
        child.once("error", error => {
          clearTimeout(timeout);
          reject(error);
        });
        child.once("exit", code => {
          if (!output.includes("transaction-open")) {
            clearTimeout(timeout);
            reject(new Error("child exited before opening transaction: " + code));
          }
        });
      });
      child.kill("SIGKILL");
      await new Promise<void>(resolve => child.once("close", () => resolve()));

      const db = new DatabaseSync(path);
      databases.push(db);
      const service = new SqliteHttpAuditHeadService(db, {
        authorize: () => ({ status: "authorized", principalId: "recovery-check" })
      });
      expect((await service.handle(request("crash-window"))).status).toBe(404);
      expect(db.prepare("SELECT COUNT(*) AS count FROM shakeflake_http_audit_idempotency").get())
        .toMatchObject({ count: 0 });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("returns a retryable response when another connection holds the write lock", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-http-lock-"));
    const path = join(directory, "audit.sqlite");
    const lockDb = new DatabaseSync(path);
    const serviceDb = new DatabaseSync(path);
    try {
      const service = new SqliteHttpAuditHeadService(serviceDb, {
        authorize: () => ({ status: "authorized", principalId: "alice" }),
        busyTimeoutMs: 0
      });
      lockDb.exec("BEGIN IMMEDIATE");
      const response = await service.handle(request("locked", "POST", "alice", {
        expected: null, replacement: head("locked", 1, "a", "b")
      }, key("9")));
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("1");
      expect(await response.json()).toEqual({ error: "database_busy" });
      lockDb.exec("ROLLBACK");
    } finally {
      try { lockDb.exec("ROLLBACK"); } catch { /* no transaction remains */ }
      lockDb.close();
      serviceDb.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects unsafe SQLite lock timeout and malformed stored head rows", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    expect(() => new SqliteHttpAuditHeadService(db, {
      authorize: () => ({ status: "authorized", principalId: "alice" }),
      busyTimeoutMs: 60_001
    })).toThrow(/busyTimeoutMs/);

    const service = new SqliteHttpAuditHeadService(db, {
      authorize: () => ({ status: "authorized", principalId: "alice" })
    });
    db.prepare(`INSERT INTO shakeflake_http_audit_heads
      (log_id, entry_count, checkpoint_head_digest, receipt_head_digest, updated_at)
      VALUES (?, ?, ?, ?, ?)`).run("corrupt-row", 1, "invalid", "invalid", "now");
    await expect(service.handle(request("corrupt-row"))).rejects.toThrow(/integrity validation/);
  });

  it("replays stale conflicts and rejects reuse of a key with a different body", async () => {
    const { service } = setup();
    const first = head("stale", 1, "a", "b");
    await service.handle(request("stale", "POST", "alice", { expected: null, replacement: first }, key("2")));
    const stale = { expected: null, replacement: head("stale", 1, "c", "d") };
    expect((await service.handle(request("stale", "POST", "alice", stale, key("3")))).status).toBe(409);
    expect((await service.handle(request("stale", "POST", "alice", stale, key("3")))).status).toBe(409);
    const changed = { expected: first, replacement: head("stale", 2, "e", "f") };
    const reused = await service.handle(request("stale", "POST", "alice", changed, key("3")));
    expect(reused.status).toBe(409);
    expect(await reused.json()).toEqual({ error: "idempotency_key_reused" });
  });

  it("scopes idempotency by principal and authenticates before replay", async () => {
    const { service } = setup();
    const payload = { expected: null, replacement: head("principals", 1, "a", "b") };
    expect((await service.handle(request("principals", "POST", "alice", payload, key("4")))).status).toBe(204);
    expect((await service.handle(request("principals", "POST", "bob", payload, key("4")))).status).toBe(409);
    expect((await service.handle(request("principals", "POST", "", payload, key("4")))).status).toBe(401);
  });

  it("rejects control characters in authenticated principal identifiers", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    const service = new SqliteHttpAuditHeadService(db, {
      authorize: () => ({ status: "authorized", principalId: "operator\u0001forged" })
    });
    expect((await service.handle(request("principal-control"))).status).toBe(401);
  });

  it("enforces authorization, methods, body limits, and strict payload shape", async () => {
    const { service } = setup();
    const denied = request("private", "GET");
    denied.headers.set("x-deny", "true");
    expect((await service.handle(denied)).status).toBe(403);
    expect((await service.handle(new Request("https://audit.example.test/v1/audit-heads/x", { method: "POST" }))).status).toBe(405);
    const huge = new Request("https://audit.example.test/v1/audit-heads/x/compare-and-swap", {
      method: "POST",
      headers: { "x-principal": "alice", "idempotency-key": key("5"), "content-length": "20000" },
      body: "{}"
    });
    expect((await service.handle(huge)).status).toBe(413);
    const wrongType = new Request("https://audit.example.test/v1/audit-heads/shape/compare-and-swap", {
      method: "POST", headers: { "x-principal": "alice", "idempotency-key": key("9"), "content-type": "text/plain" }, body: "{}"
    });
    expect((await service.handle(wrongType)).status).toBe(415);
    const malformed = request("shape", "POST", "alice", {
      expected: null, replacement: head("shape", 1, "a", "b"), extra: true
    }, key("6"));
    expect((await service.handle(malformed)).status).toBe(400);
  });

  it("preserves the head and idempotency outcome across a file-backed database reopen", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-http-service-"));
    const path = join(directory, "audit.sqlite");
    try {
      let db = new DatabaseSync(path);
      let service = new SqliteHttpAuditHeadService(db, {
        authorize: () => ({ status: "authorized", principalId: "alice" })
      });
      const payload = { expected: null, replacement: head("reopen-http", 1, "a", "b") };
      expect((await service.handle(request("reopen-http", "POST", "alice", payload, key("7")))).status).toBe(204);
      db.close();

      db = new DatabaseSync(path);
      service = new SqliteHttpAuditHeadService(db, {
        authorize: () => ({ status: "authorized", principalId: "alice" })
      });
      expect((await service.handle(request("reopen-http", "POST", "alice", payload, key("7")))).status).toBe(204);
      expect(await (await service.handle(request("reopen-http"))).json()).toMatchObject({ head: payload.replacement });
      db.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("creates an integrity-checked online backup that can be reopened as a restored service", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-http-backup-"));
    const sourcePath = join(directory, "source.sqlite");
    const backupPath = join(directory, "backup.sqlite");
    const sourceDb = new DatabaseSync(sourcePath);
    try {
      const sourceService = new SqliteHttpAuditHeadService(sourceDb, {
        authorize: () => ({ status: "authorized", principalId: "backup-test" })
      });
      const payload = { expected: null, replacement: head("backup-restore", 1, "a", "b") };
      expect((await sourceService.handle(request("backup-restore", "POST", "operator", payload, key("7")))).status).toBe(204);

      const result = await backupSqliteDatabase(sourceDb, backupPath);
      expect(result.integrity).toBe("ok");
      expect(["file-and-directory-synced", "file-synced-directory-sync-unsupported"]).toContain(result.durability);
      expect(result.pagesCopied).toBeGreaterThan(0);
      expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(result.manifestPath).toBe(backupPath + ".manifest.json");
      expect(await verifySqliteBackup(backupPath)).toMatchObject({
        format: "shakeflake-sqlite-backup",
        formatVersion: 1,
        pagesCopied: result.pagesCopied,
        sha256: result.sha256
      });

      const restoredDb = new DatabaseSync(backupPath);
      try {
        const restoredService = new SqliteHttpAuditHeadService(restoredDb, {
          authorize: () => ({ status: "authorized", principalId: "backup-test" })
        });
        expect(restoredService.healthCheck()).toEqual({ status: "healthy", integrity: "ok", schema: "ok" });
        expect(await (await restoredService.handle(request("backup-restore"))).json())
          .toMatchObject({ head: payload.replacement });
        expect((await restoredService.handle(request("backup-restore", "POST", "operator", payload, key("7")))).status)
          .toBe(204);
      } finally {
        restoredDb.close();
      }
    } finally {
      sourceDb.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("never replaces an existing backup destination or manifest", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-no-replace-"));
    const sourceDb = new DatabaseSync(":memory:");
    databases.push(sourceDb);
    const existingBackup = join(directory, "existing.sqlite");
    const existingManifest = join(directory, "manifest-collision.sqlite.manifest.json");
    const manifestCollisionBackup = join(directory, "manifest-collision.sqlite");
    try {
      writeFileSync(existingBackup, "preserve-existing-database");
      await expect(backupSqliteDatabase(sourceDb, existingBackup)).rejects.toMatchObject({ code: "EEXIST" });
      expect(readFileSync(existingBackup, "utf8")).toBe("preserve-existing-database");
      expect(existsSync(existingBackup + ".manifest.json")).toBe(false);

      writeFileSync(existingManifest, "preserve-existing-manifest");
      await expect(backupSqliteDatabase(sourceDb, manifestCollisionBackup)).rejects.toMatchObject({ code: "EEXIST" });
      expect(readFileSync(existingManifest, "utf8")).toBe("preserve-existing-manifest");
      // The database name was published before the manifest collision. It is
      // deliberately left unmanifested instead of replacing trusted metadata.
      expect(existsSync(manifestCollisionBackup)).toBe(true);
      await expect(verifySqliteBackup(manifestCollisionBackup, existingManifest)).rejects.toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a SQLite backup whose bytes no longer match its manifest", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-http-backup-tamper-"));
    const sourcePath = join(directory, "source.sqlite");
    const backupPath = join(directory, "backup.sqlite");
    const sourceDb = new DatabaseSync(sourcePath);
    try {
      new SqliteHttpAuditHeadService(sourceDb, {
        authorize: () => ({ status: "authorized", principalId: "backup-test" })
      });
      await backupSqliteDatabase(sourceDb, backupPath);
      appendFileSync(backupPath, Buffer.from("modified"));
      await expect(verifySqliteBackup(backupPath)).rejects.toThrow("SHA-256 digest does not match");
    } finally {
      sourceDb.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it("retains only the requested newest verified backup generations", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-generations-"));
    const sourceDb = new DatabaseSync(":memory:");
    databases.push(sourceDb);
    try {
      new SqliteHttpAuditHeadService(sourceDb, {
        authorize: () => ({ status: "authorized", principalId: "generation-test" })
      });
      const first = await createSqliteBackupGeneration(sourceDb, directory, { prefix: "daily" });
      expect(first.removedGenerations).toEqual([]);
      expect(await verifySqliteBackup(first.destinationPath)).toMatchObject({ sha256: first.sha256 });

      const second = await createSqliteBackupGeneration(sourceDb, directory, { prefix: "daily", retain: 1 });
      expect(second.removedGenerations).toEqual([first.generationId + ".sqlite"]);
      expect(readdirSync(directory).sort()).toEqual([
        second.generationId + ".sqlite",
        second.generationId + ".sqlite.manifest.json"
      ]);
      await expect(verifySqliteBackup(first.destinationPath)).rejects.toThrow();
      expect(await verifySqliteBackup(second.destinationPath)).toMatchObject({ sha256: second.sha256 });
      await expect(createSqliteBackupGeneration(sourceDb, directory, { retain: 0 })).rejects.toThrow(/retain/);

      const beforeFailure = readdirSync(directory).sort();
      sourceDb.close();
      await expect(createSqliteBackupGeneration(sourceDb, directory, { prefix: "daily", retain: 1 })).rejects.toThrow();
      expect(readdirSync(directory).sort()).toEqual(beforeFailure);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("uses an exclusive fail-fast filesystem lock and releases it after completion", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-filesystem-lock-"));
    const lockPath = join(directory, ".rotation.lock");
    let releaseOperation!: () => void;
    let signalEntered!: () => void;
    const entered = new Promise<void>(resolve => { signalEntered = resolve; });
    try {
      const first = withSqliteFilesystemLock(lockPath, () =>
        new Promise<void>(resolve => { releaseOperation = resolve; signalEntered(); })
      );
      await entered;
      expect(existsSync(lockPath)).toBe(true);
      await expect(withSqliteFilesystemLock(lockPath, async () => undefined))
        .rejects.toBeInstanceOf(SqliteFilesystemLockError);
      releaseOperation();
      await expect(first).resolves.toBeUndefined();
      expect(existsSync(lockPath)).toBe(false);

      await expect(withSqliteFilesystemLock(lockPath, async () => "released"))
        .resolves.toBe("released");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("inspects lock metadata without making unsafe PID liveness assumptions", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-lock-inspection-"));
    const lockPath = join(directory, ".rotation.lock");
    try {
      await expect(inspectSqliteFilesystemLock(lockPath)).resolves.toMatchObject({ status: "missing" });
      await mkdirSync(join(lockPath));
      await expect(inspectSqliteFilesystemLock(lockPath)).resolves.toMatchObject({ status: "incomplete" });
      await writeFileSync(join(lockPath, "owner.json"), "{not-json");
      await expect(inspectSqliteFilesystemLock(lockPath)).resolves.toMatchObject({ status: "malformed" });
      await rmSync(lockPath, { recursive: true, force: true });
      let operationError: Error | undefined;
      try {
        await withSqliteFilesystemLock(lockPath, async () => { throw new Error("operation failed"); });
      } catch (error) { operationError = error as Error; }
      expect(operationError?.message).toBe("operation failed");
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("serializes concurrent backup generation and retention operations", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-lock-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    try {
      source.exec("CREATE TABLE lock_test (value INTEGER)");
      const outcomes = await Promise.allSettled([
        createSqliteBackupGeneration(source, directory, { prefix: "locked", retain: 1 }),
        createSqliteBackupGeneration(source, directory, { prefix: "locked", retain: 1 })
      ]);
      expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
      const rejected = outcomes.find(result => result.status === "rejected");
      expect(rejected?.status === "rejected" ? rejected.reason : null)
        .toBeInstanceOf(SqliteFilesystemLockError);
      expect((await listSqliteBackupGenerations(directory, { prefix: "locked" }))
        .filter(generation => generation.status === "verified")).toHaveLength(1);
      expect(existsSync(join(directory, ".locked.rotation.lock"))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("recovers interrupted restore journals without discarding the previous database", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-recovery-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const journalPath = targetPath + ".restore-journal.json";
    const recoveryToken = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + recoveryToken + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + recoveryToken + ".sqlite";
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      source.prepare("INSERT INTO sample VALUES (?)").run("backup");
      await backupSqliteDatabase(source, backupPath);
      const manifest = await verifySqliteBackup(backupPath);

      const target = new DatabaseSync(targetPath);
      target.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      target.prepare("INSERT INTO sample VALUES (?)").run("original");
      target.close();

      writeFileSync(stagedPath, "incomplete candidate");
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: true,
        phase: "prepared",
        manifest
      }));
      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "rolled-back" });
      expect(existsSync(targetPath)).toBe(true);
      expect(existsSync(journalPath)).toBe(false);
      expect(existsSync(stagedPath)).toBe(false);

      renameSync(targetPath, rollbackPath);
      writeFileSync(stagedPath, "incomplete candidate");
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: true,
        phase: "prepared",
        manifest
      }));
      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({ status: "rolled-back" });
      const restoredOriginal = new DatabaseSync(targetPath, { readOnly: true });
      expect(restoredOriginal.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
      restoredOriginal.close();
      expect(existsSync(rollbackPath)).toBe(false);
      expect(existsSync(journalPath)).toBe(false);
      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "nothing-to-recover"
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("cleans only UUID-scoped orphan restore temporaries when no journal exists", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-orphans-"));
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const journalTemporary = targetPath + ".restore-journal.json.tmp-" + token;
    const unrelated = join(directory, ".target.sqlite.restore-not-a-uuid.tmp");
    try {
      writeFileSync(stagedPath, "orphan stage");
      writeFileSync(journalTemporary, "incomplete journal write");
      writeFileSync(unrelated, "unrelated file");

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "nothing-to-recover",
        targetPath
      });
      expect(existsSync(stagedPath)).toBe(false);
      expect(existsSync(journalTemporary)).toBe(false);
      expect(existsSync(unrelated)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("does not follow or remove symlinked orphan cleanup candidates", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-orphan-symlink-"));
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const outsidePath = join(directory, "outside.txt");
    const journalTemporary = targetPath + ".restore-journal.json.tmp-" + token;
    try {
      writeFileSync(outsidePath, "must remain untouched");
      symlinkSync(outsidePath, stagedPath);
      symlinkSync(outsidePath, journalTemporary);

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "nothing-to-recover",
        targetPath
      });
      expect(lstatSync(stagedPath).isSymbolicLink()).toBe(true);
      expect(lstatSync(journalTemporary).isSymbolicLink()).toBe(true);
      expect(readFileSync(outsidePath, "utf8")).toBe("must remain untouched");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves orphan candidates when a malformed restore journal requires manual review", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-orphan-malformed-"));
    const targetPath = join(directory, "target.sqlite");
    const journalPath = targetPath + ".restore-journal.json";
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const journalTemporary = journalPath + ".tmp-" + token;
    try {
      writeFileSync(journalPath, "{ malformed");
      writeFileSync(stagedPath, "preserve for manual review");
      writeFileSync(journalTemporary, "preserve journal evidence");

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "manual-intervention",
        targetPath
      });
      expect(readFileSync(stagedPath, "utf8")).toBe("preserve for manual review");
      expect(readFileSync(journalTemporary, "utf8")).toBe("preserve journal evidence");
      expect(readFileSync(journalPath, "utf8")).toBe("{ malformed");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("recognizes an installed backup before the installed journal phase is written", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-installed-window-"));
    const source = new DatabaseSync(":memory:");
    const prior = new DatabaseSync(join(directory, "rollback.sqlite"));
    databases.push(source, prior);
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const journalPath = targetPath + ".restore-journal.json";
    const recoveryToken = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + recoveryToken + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + recoveryToken + ".sqlite";
    try {
      source.exec("CREATE TABLE replacement (value TEXT NOT NULL)");
      source.prepare("INSERT INTO replacement VALUES (?)").run("installed");
      await backupSqliteDatabase(source, backupPath);
      const manifest = await verifySqliteBackup(backupPath);
      prior.exec("CREATE TABLE original (value TEXT NOT NULL)");
      prior.prepare("INSERT INTO original VALUES (?)").run("retained");
      prior.close();
      renameSync(join(directory, "rollback.sqlite"), rollbackPath);
      // Simulate the exact verified backup already atomically renamed into
      // targetPath while the durable journal still says previous-moved.
      renameSync(backupPath, targetPath);
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: true,
        phase: "previous-moved",
        manifest
      }) + "\n");

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "completed",
        targetPath,
        rollbackPath
      });
      const restored = new DatabaseSync(targetPath, { readOnly: true });
      expect(restored.prepare("SELECT value FROM replacement").get()).toEqual({ value: "installed" });
      restored.close();
      expect(existsSync(rollbackPath)).toBe(true);
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("recognizes a valid restored prior target when journal cleanup was interrupted", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-stale-journal-"));
    const source = new DatabaseSync(":memory:");
    const prior = new DatabaseSync(join(directory, "target.sqlite"));
    databases.push(source, prior);
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const journalPath = targetPath + ".restore-journal.json";
    const recoveryToken = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + recoveryToken + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + recoveryToken + ".sqlite";
    try {
      source.exec("CREATE TABLE replacement (value TEXT NOT NULL)");
      await backupSqliteDatabase(source, backupPath);
      const manifest = await verifySqliteBackup(backupPath);
      prior.exec("CREATE TABLE original (value TEXT NOT NULL)");
      prior.prepare("INSERT INTO original VALUES (?)").run("preserved");
      prior.close();
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: true,
        phase: "previous-moved",
        manifest
      }));

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "rolled-back",
        targetPath,
        rollbackPath: null
      });
      const restored = new DatabaseSync(targetPath, { readOnly: true });
      expect(restored.prepare("SELECT value FROM original").get()).toEqual({ value: "preserved" });
      restored.close();
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not replace the target when a retained rollback candidate is not a valid SQLite database", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-invalid-rollback-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const journalPath = targetPath + ".restore-journal.json";
    const recoveryToken = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + recoveryToken + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + recoveryToken + ".sqlite";
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      await backupSqliteDatabase(source, backupPath);
      const manifest = await verifySqliteBackup(backupPath);
      writeFileSync(targetPath, "candidate-target-must-remain");
      writeFileSync(rollbackPath, "not a SQLite database");
      writeFileSync(stagedPath, "incomplete staged candidate");
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: true,
        phase: "previous-moved",
        manifest
      }));

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "manual-intervention",
        rollbackPath,
        reason: expect.stringContaining("failed SQLite integrity")
      });
      expect(readFileSync(targetPath, "utf8")).toBe("candidate-target-must-remain");
      expect(readFileSync(rollbackPath, "utf8")).toBe("not a SQLite database");
      expect(existsSync(journalPath)).toBe(true);
      expect(existsSync(stagedPath)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves a non-file target occupant before installing the retained rollback", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-retry-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const journalPath = targetPath + ".restore-journal.json";
    const recoveryToken = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + recoveryToken + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + recoveryToken + ".sqlite";
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      await backupSqliteDatabase(source, backupPath);
      const manifest = await verifySqliteBackup(backupPath);

      const rollback = new DatabaseSync(rollbackPath);
      rollback.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      rollback.prepare("INSERT INTO sample VALUES (?)").run("original");
      rollback.close();
      mkdirSync(targetPath);
      writeFileSync(stagedPath, "incomplete staged candidate");
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: true,
        phase: "previous-moved",
        manifest
      }));

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "rolled-back",
        rollbackPath: null,
        reason: null
      });
      expect(existsSync(targetPath)).toBe(true);
      expect(existsSync(rollbackPath)).toBe(false);
      expect(existsSync(journalPath)).toBe(false);
      expect(existsSync(stagedPath)).toBe(false);

      const restored = new DatabaseSync(targetPath, { readOnly: true });
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "original" });
      restored.close();
      const preserved = readdirSync(directory).find(name => name.startsWith("target.sqlite.recovery-conflict-"));
      expect(preserved).toBeDefined();
      expect(statSync(join(directory, preserved!)).isDirectory()).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("recovers the prepared journal when the previous target moved before the phase update", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-restore-prepared-move-crash-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      source.prepare("INSERT INTO sample VALUES (?)").run("new-state");
      await backupSqliteDatabase(source, backupPath);
      const manifest = await verifySqliteBackup(backupPath);

      const previous = new DatabaseSync(targetPath);
      previous.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      previous.prepare("INSERT INTO sample VALUES (?)").run("previous-state");
      previous.close();

      // Simulate termination after target -> rollback rename, but before the
      // journal could advance from prepared to previous-moved.
      renameSync(targetPath, rollbackPath);
      writeFileSync(stagedPath, "staged candidate");
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: true,
        phase: "prepared",
        manifest
      }));

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "rolled-back",
        rollbackPath: null,
        reason: null
      });
      const restored = new DatabaseSync(targetPath, { readOnly: true });
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "previous-state" });
      restored.close();
      expect(existsSync(rollbackPath)).toBe(false);
      expect(existsSync(stagedPath)).toBe(false);
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("recognizes an installed backup when termination precedes the installed journal update", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-restore-installed-crash-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      source.prepare("INSERT INTO sample VALUES (?)").run("installed-state");
      await backupSqliteDatabase(source, backupPath);
      const manifest = await verifySqliteBackup(backupPath);

      const previous = new DatabaseSync(rollbackPath);
      previous.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      previous.prepare("INSERT INTO sample VALUES (?)").run("previous-state");
      previous.close();

      // The staged file has already been renamed to target, while the durable
      // journal still says previous-moved.
      renameSync(backupPath, targetPath);
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: true,
        phase: "previous-moved",
        manifest
      }));

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "completed",
        rollbackPath,
        reason: null
      });
      const restored = new DatabaseSync(targetPath, { readOnly: true });
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "installed-state" });
      restored.close();
      expect(existsSync(rollbackPath)).toBe(true);
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("restores a verified backup through staging and retains the previous database", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-restore-"));
    const sourcePath = join(directory, "source.sqlite");
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const source = new DatabaseSync(sourcePath);
    source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
    source.prepare("INSERT INTO sample VALUES (?)").run("from-backup");
    await backupSqliteDatabase(source, backupPath);
    source.close();

    const target = new DatabaseSync(targetPath);
    target.exec("CREATE TABLE sample (value TEXT NOT NULL)");
    target.prepare("INSERT INTO sample VALUES (?)").run("previous-state");
    target.close();

    try {
      const result = await restoreSqliteBackup(backupPath, targetPath);
      expect(result).toMatchObject({
        restoredPath: targetPath,
        rollbackPath: expect.stringContaining(targetPath + ".rollback-"),
        integrity: "ok"
      });
      const restored = new DatabaseSync(targetPath, { readOnly: true });
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "from-backup" });
      restored.close();

      const rollback = new DatabaseSync(result.rollbackPath!, { readOnly: true });
      expect(rollback.prepare("SELECT value FROM sample").get()).toEqual({ value: "previous-state" });
      rollback.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("refuses to accept a symlink as an already-installed recovery target", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-target-symlink-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    try {
      await backupSqliteDatabase(source, backupPath);
      const manifest = await verifySqliteBackup(backupPath);
      symlinkSync(backupPath, targetPath);
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: false,
        phase: "installed",
        manifest
      }));

      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "manual-intervention",
        reason: expect.stringContaining("not a regular file")
      });
      expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);
      expect(existsSync(journalPath)).toBe(true);
      expect(existsSync(backupPath)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("refuses to replace a dangling symlink used as the restore target", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-restore-symlink-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
    source.prepare("INSERT INTO sample VALUES (?)").run("backup");
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    await backupSqliteDatabase(source, backupPath);
    symlinkSync(join(directory, "missing-target"), targetPath);
    try {
      await expect(restoreSqliteBackup(backupPath, targetPath)).rejects.toThrow("not a regular file");
      expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses restore when a target SQLite WAL sidecar exists", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-restore-wal-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    const backupPath = join(directory, "backup.sqlite");
    const targetPath = join(directory, "target.sqlite");
    try {
      source.exec("CREATE TABLE sample (value TEXT)");
      await backupSqliteDatabase(source, backupPath);
      const target = new DatabaseSync(targetPath);
      target.close();
      appendFileSync(targetPath + "-wal", "pending");
      await expect(restoreSqliteBackup(backupPath, targetPath)).rejects.toThrow(/sidecar files/);
      expect(readdirSync(directory)).toContain("target.sqlite");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("lists backup generations and exposes invalid files without hiding them", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-backup-inspection-"));
    const sourceDb = new DatabaseSync(":memory:");
    databases.push(sourceDb);
    try {
      new SqliteHttpAuditHeadService(sourceDb, {
        authorize: () => ({ status: "authorized", principalId: "inspection-test" })
      });
      const older = await createSqliteBackupGeneration(sourceDb, directory, { prefix: "inspect" });
      const newer = await createSqliteBackupGeneration(sourceDb, directory, { prefix: "inspect" });
      appendFileSync(newer.destinationPath, "tampered");
      const entries = await listSqliteBackupGenerations(directory, { prefix: "inspect" });
      expect(entries).toHaveLength(2);
      expect(entries.map(entry => entry.generationId)).toEqual([
        newer.generationId,
        older.generationId
      ]);
      expect(entries[0]).toMatchObject({ status: "invalid", manifest: null });
      expect(entries[0]?.error).toContain("SHA-256 digest does not match");
      expect(entries[1]).toMatchObject({
        status: "verified",
        manifest: { sha256: older.sha256 },
        sizeBytes: expect.any(Number),
        error: null
      });
      await expect(listSqliteBackupGenerations(directory, { prefix: "../unsafe" })).rejects.toThrow(/prefix/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("inspects recovery state without mutation and restores only an explicitly selected verified generation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-manager-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    const targetPath = join(directory, "target.sqlite");
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      source.prepare("INSERT INTO sample VALUES (?)").run("selected-generation");
      const generation = await createSqliteBackupGeneration(source, directory, { prefix: "managed" });
      const manager = new SqliteRecoveryManager(directory, { prefix: "managed" });

      const journalPath = targetPath + ".restore-journal.json";
      writeFileSync(journalPath, "{ malformed");
      const before = readdirSync(directory).sort();
      const snapshot = await manager.inspect(targetPath);
      expect(snapshot.generations).toHaveLength(1);
      expect(snapshot.generations[0]).toMatchObject({
        generationId: generation.generationId,
        status: "verified"
      });
      expect(snapshot.restore).toMatchObject({ status: "invalid" });
      expect(readdirSync(directory).sort()).toEqual(before);
      expect(existsSync(journalPath)).toBe(true);

      // Invalid journal state is intentionally left untouched by inspection;
      // the operator must resolve it before any restore operation.
      rmSync(journalPath);
      await expect(manager.restoreGeneration("not-a-generation", targetPath))
        .rejects.toThrow(/does not exist/);
      await expect(manager.restoreGeneration(generation.generationId, targetPath))
        .resolves.toMatchObject({ restoredPath: targetPath, integrity: "ok" });
      const restored = new DatabaseSync(targetPath, { readOnly: true });
      expect(restored.prepare("SELECT value FROM sample").get()).toEqual({ value: "selected-generation" });
      restored.close();
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("routes explicit recovery through the manager without recovering during inspection", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-manager-explicit-"));
    const source = new DatabaseSync(":memory:");
    databases.push(source);
    const targetPath = join(directory, "target.sqlite");
    const token = "12345678-1234-4234-8234-123456789abc";
    const stagedPath = join(directory, ".target.sqlite.restore-" + token + ".tmp");
    const rollbackPath = targetPath + ".rollback-" + token + ".sqlite";
    const journalPath = targetPath + ".restore-journal.json";
    try {
      source.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      await backupSqliteDatabase(source, join(directory, "backup.sqlite"));
      const manifest = await verifySqliteBackup(join(directory, "backup.sqlite"));
      const target = new DatabaseSync(targetPath);
      target.exec("CREATE TABLE previous (value TEXT)");
      target.close();
      renameSync(targetPath, rollbackPath);
      writeFileSync(stagedPath, "incomplete");
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath,
        rollbackPath,
        hadPreviousTarget: true,
        phase: "previous-moved",
        manifest
      }));

      const manager = new SqliteRecoveryManager(directory);
      await expect(manager.inspect(targetPath)).resolves.toMatchObject({
        restore: { status: "valid", phase: "previous-moved", rollbackExists: true }
      });
      expect(existsSync(journalPath)).toBe(true);
      await expect(manager.recover(targetPath)).resolves.toMatchObject({ status: "rolled-back" });
      expect(existsSync(targetPath)).toBe(true);
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses recovery for a target-mismatched journal without touching referenced files", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-recovery-invalid-journal-"));
    const targetPath = join(directory, "target.sqlite");
    const unrelatedPath = join(directory, "unrelated.sqlite");
    const journalPath = targetPath + ".restore-journal.json";
    try {
      writeFileSync(unrelatedPath, "preserve-me");
      writeFileSync(journalPath, JSON.stringify({
        format: "shakeflake-sqlite-restore-journal",
        version: 1,
        targetPath,
        stagedPath: unrelatedPath,
        rollbackPath: targetPath + ".rollback-12345678-1234-4234-8234-123456789abc.sqlite",
        hadPreviousTarget: true,
        phase: "previous-moved",
        manifest: {
          format: "shakeflake-sqlite-backup",
          formatVersion: 1,
          createdAt: "2026-12-20T00:00:00.000Z",
          pagesCopied: 1,
          sha256: "a".repeat(64)
        }
      }));
      const before = readdirSync(directory).sort();
      await expect(recoverSqliteBackupRestore(targetPath)).resolves.toMatchObject({
        status: "manual-intervention",
        targetPath
      });
      expect(readdirSync(directory).sort()).toEqual(before);
      expect(existsSync(unrelatedPath)).toBe(true);
      expect(existsSync(journalPath)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports SQLite integrity and required schema health", () => {
    const { db, service } = setup();
    expect(service.healthCheck()).toEqual({ status: "healthy", integrity: "ok", schema: "ok" });
    db.exec("DROP INDEX shakeflake_http_audit_idempotency_created_at");
    expect(service.healthCheck()).toEqual({ status: "unhealthy", integrity: "ok", schema: "missing" });
  });

  it("reports aggregate and per-log statistics without exposing idempotency identities", async () => {
    const { service } = setup();
    const first = head("stats-a", 1, "a", "b");
    const second = head("stats-b", 1, "c", "d");
    await service.handle(request("stats-a", "POST", "alice", { expected: null, replacement: first }, key("a")));
    await service.handle(request("stats-b", "POST", "bob", { expected: null, replacement: second }, key("b")));
    expect(service.getStatistics()).toMatchObject({
      auditHeadCount: 2,
      idempotencyRecordCount: 2,
      oldestIdempotencyRecordAt: expect.any(String),
      newestIdempotencyRecordAt: expect.any(String)
    });
    expect(service.getStatistics("stats-a")).toMatchObject({
      logId: "stats-a",
      auditHeadCount: 1,
      idempotencyRecordCount: 1
    });
    expect(Object.keys(service.getStatistics())).not.toContain("principalId");
    expect(() => service.getStatistics(" ")).toThrow(/logId/);
  });

  it("prunes idempotency outcomes only before an explicit cutoff in bounded batches", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    let currentTime = new Date("2020-01-01T00:00:00.000Z");
    const service = new SqliteHttpAuditHeadService(db, {
      authorize: () => ({ status: "authorized", principalId: "retention-client" }),
      now: () => new Date(currentTime)
    });
    for (const [logId, suffix] of [["old-a", "a"], ["old-b", "b"]] as const) {
      const replacement = head(logId, 1, "a", "b");
      expect((await service.handle(request(logId, "POST", "alice", {
        expected: null, replacement
      }, key(suffix)))).status).toBe(204);
    }
    currentTime = new Date("2024-01-01T00:00:00.000Z");
    const recent = head("recent", 1, "c", "d");
    expect((await service.handle(request("recent", "POST", "alice", {
      expected: null, replacement: recent
    }, key("c")))).status).toBe(204);

    expect(service.pruneIdempotencyRecords(new Date("2023-01-01T00:00:00.000Z"), 1)).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS count FROM shakeflake_http_audit_idempotency").get())
      .toMatchObject({ count: 2 });
    expect(service.pruneIdempotencyRecords(new Date("2023-01-01T00:00:00.000Z"), 10)).toBe(1);
    expect(service.pruneIdempotencyRecords(new Date("2023-01-01T00:00:00.000Z"), 10)).toBe(0);
    expect((await service.handle(request("recent", "POST", "alice", {
      expected: null, replacement: recent
    }, key("c")))).status).toBe(204);
    expect(() => service.pruneIdempotencyRecords(new Date("invalid"))).toThrow(/valid Date/);
    expect(() => service.pruneIdempotencyRecords(new Date(), 0)).toThrow(/limit/);
  });

  it("rolls back the head update when idempotency persistence fails", async () => {
    const { db, service } = setup();
    db.exec(`CREATE TRIGGER reject_http_idempotency BEFORE INSERT ON shakeflake_http_audit_idempotency
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
    const candidate = head("rollback-http", 1, "a", "b");
    await expect(service.handle(request("rollback-http", "POST", "alice", {
      expected: null, replacement: candidate
    }, key("8")))).rejects.toThrow(/injected failure/);
    expect(db.prepare("SELECT COUNT(*) AS count FROM shakeflake_http_audit_heads").get()).toMatchObject({ count: 0 });
  });
});
