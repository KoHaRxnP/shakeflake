import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBearerAuditHeadAuthorizer,
  createNodeHttpAuditHeadServer,
  SqliteHttpAuditHeadService
} from "../packages/audit-store/src/index.js";
import type { Server } from "node:http";

const databases: DatabaseSync[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())
    );
  }
  for (const db of databases.splice(0)) db.close();
});

describe("Node HTTP audit-head server adapter", () => {
  it("serves the SQLite handler over a real Node HTTP listener with bearer authentication", async () => {
    const db = new DatabaseSync(":memory:");
    databases.push(db);
    const authorize = createBearerAuditHeadAuthorizer({
      authenticate: token => token === "valid-token" ? { id: "service-client" } : null,
      authorize: (principal, logId, action) =>
        principal.id === "service-client" && logId.startsWith("tenant-a/") &&
        (action === "read" || action === "compare-and-swap")
    });
    const service = new SqliteHttpAuditHeadService(db, { authorize });
    const server = createNodeHttpAuditHeadServer(service);
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}/v1/audit-heads/tenant-a%2Fregistry`;
    const headers = {
      authorization: "Bearer valid-token",
      "content-type": "application/json"
    };
    const replacement = {
      logId: "tenant-a/registry",
      entryCount: 1,
      checkpointHeadDigest: "a".repeat(64),
      receiptHeadDigest: "b".repeat(64)
    };

    const unauthorized = await fetch(base);
    expect(unauthorized.status).toBe(401);

    const denied = await fetch(base.replace("tenant-a%2Fregistry", "tenant-b%2Fregistry"), {
      headers
    });
    expect(denied.status).toBe(403);

    const write = await fetch(`${base}/compare-and-swap`, {
      method: "POST",
      headers: { ...headers, "idempotency-key": "c".repeat(64) },
      body: JSON.stringify({ expected: null, replacement })
    });
    expect(write.status).toBe(204);

    const read = await fetch(base, { headers: { authorization: "Bearer valid-token" } });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ head: replacement });
  });

  it("maps unexpected handler failures to a non-disclosing 500 response", async () => {
    const server = createNodeHttpAuditHeadServer({
      handle: async () => { throw new Error("sensitive database detail"); }
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/audit-heads/test`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_server_error" });
  });
});
