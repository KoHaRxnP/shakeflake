import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backupSqliteDatabase, HttpExternalAuditHeadCas, SqliteHttpAuditHeadService } from "../packages/audit-store/src/index.js";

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

  it("serializes repeated audit-head advances across independent writer processes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "shakeflake-http-processes-"));
    const path = join(directory, "audit.sqlite");
    const initializer = new DatabaseSync(path);
    initializer.exec(\`
      CREATE TABLE shakeflake_http_audit_heads (
        log_id TEXT PRIMARY KEY,
        entry_count INTEGER NOT NULL CHECK (entry_count >= 1),
        checkpoint_head_digest TEXT NOT NULL,
        receipt_head_digest TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    \`);
    initializer.close();

    const script = String.raw\`
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      const worker = Number(process.argv[2]);
      const iterations = Number(process.argv[3]);
      db.exec("PRAGMA busy_timeout = 10000");
      for (let i = 0; i < iterations; i++) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const row = db.prepare("SELECT entry_count FROM shakeflake_http_audit_heads WHERE log_id = ?").get("process-stress");
          const next = Number(row?.entry_count ?? 0) + 1;
          const checkpoint = (BigInt(next) * 2n + BigInt(worker)).toString(16).padStart(64, "0");
          const receipt = (BigInt(next) * 3n + BigInt(worker)).toString(16).padStart(64, "0");
          db.prepare(\`
            INSERT INTO shakeflake_http_audit_heads
              (log_id, entry_count, checkpoint_head_digest, receipt_head_digest, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(log_id) DO UPDATE SET
              entry_count=excluded.entry_count,
              checkpoint_head_digest=excluded.checkpoint_head_digest,
              receipt_head_digest=excluded.receipt_head_digest,
              updated_at=excluded.updated_at
          \`).run("process-stress", next, checkpoint, receipt, new Date().toISOString());
          db.exec("COMMIT");
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch {}
          throw error;
        }
      }
      db.close();
      process.stdout.write(String(iterations));
    \`;

    const runWorker = (worker: number) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", script, path, String(worker), "40"], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("writer process timed out"));
      }, 30_000);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.once("error", error => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("close", code => {
        clearTimeout(timeout);
        if (code === 0 && stdout === "40") resolve();
        else reject(new Error("writer process failed: " + code + " " + stderr));
      });
    });

    try {
      await Promise.all([runWorker(1), runWorker(2)]);
      const verify = new DatabaseSync(path, { readOnly: true });
      try {
        expect(verify.prepare("SELECT entry_count FROM shakeflake_http_audit_heads WHERE log_id = ?")
          .get("process-stress")).toMatchObject({ entry_count: 80 });
      } finally {
        verify.close();
      }
    } finally {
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
      expect(result.pagesCopied).toBeGreaterThan(0);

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
