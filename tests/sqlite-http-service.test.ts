import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteHttpAuditHeadService } from "../packages/audit-store/src/index.js";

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
  for (const db of databases.splice(0)) db.close();
});

describe("SqliteHttpAuditHeadService", () => {
  it("persists a successful CAS and its idempotent result atomically", async () => {
    const { db, service } = setup();
    const first = head("persisted", 1, "a", "b");
    const payload = { expected: null, replacement: first };
    expect((await service.handle(request("persisted", "POST", "alice", payload, key("1")))).status).toBe(204);
    expect((await service.handle(request("persisted"))).status).toBe(200);
    expect((await service.handle(request("persisted", "POST", "alice", payload, key("1")))).status).toBe(204);
    expect(db.prepare("SELECT COUNT(*) AS count FROM shakeflake_http_audit_idempotency").get()).toMatchObject({ count: 1 });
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
    const malformed = request("shape", "POST", "alice", {
      expected: null, replacement: head("shape", 1, "a", "b"), extra: true
    }, key("6"));
    expect((await service.handle(malformed)).status).toBe(400);
  });

  it("preserves the head and idempotency outcome when the service is reconstructed", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    let service = new SqliteHttpAuditHeadService(db, {
      authorize: () => ({ status: "authorized", principalId: "alice" })
    });
    const payload = { expected: null, replacement: head("reopen-http", 1, "a", "b") };
    expect((await service.handle(request("reopen-http", "POST", "alice", payload, key("7")))).status).toBe(204);
    service = new SqliteHttpAuditHeadService(db, {
      authorize: () => ({ status: "authorized", principalId: "alice" })
    });
    expect((await service.handle(request("reopen-http", "POST", "alice", payload, key("7")))).status).toBe(204);
    expect(await (await service.handle(request("reopen-http"))).json()).toMatchObject({ head: payload.replacement });
  });
});
