import { describe, expect, it, vi } from "vitest";
import {
  HttpExternalAuditHeadCas, HttpExternalAuditHeadError,
  type ExternalAuditHead
} from "../packages/audit-store/src/index.js";
import { runExternalAuditHeadCasConformance } from "./helpers/external-audit-head-cas-conformance.js";

function createService() {
  const heads = new Map<string, ExternalAuditHead>();
  const requests: Array<{ method: string; headers: Headers; body?: string }> = [];
  const fetchMock: typeof fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const requestBody = typeof init.body === "string" ? { body: init.body } : {};
    requests.push({ method, headers, ...requestBody });
    const match = url.pathname.match(/\/v1\/audit-heads\/([^/]+)(?:\/compare-and-swap)?$/);
    if (!match) return new Response(null, { status: 404 });
    const logId = decodeURIComponent(match[1]!);
    if (method === "GET") {
      const head = heads.get(logId);
      return head
        ? Response.json({ head })
        : new Response(null, { status: 404 });
    }
    if (method === "POST" && url.pathname.endsWith("/compare-and-swap")) {
      const payload = JSON.parse(String(init.body)) as {
        expected: ExternalAuditHead | null;
        replacement: ExternalAuditHead;
      };
      const current = heads.get(logId) ?? null;
      const same = (a: ExternalAuditHead | null, b: ExternalAuditHead | null) =>
        a === null ? b === null : b !== null &&
          a.logId === b.logId && a.entryCount === b.entryCount &&
          a.checkpointHeadDigest === b.checkpointHeadDigest &&
          a.receiptHeadDigest === b.receiptHeadDigest;
      if (!same(current, payload.expected)) return new Response(null, { status: 409 });
      heads.set(logId, payload.replacement);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  };
  return { heads, requests, fetchMock };
}

function head(logId: string, entryCount: number, checkpoint: string, receipt: string): ExternalAuditHead {
  return {
    logId, entryCount,
    checkpointHeadDigest: checkpoint.repeat(64),
    receiptHeadDigest: receipt.repeat(64)
  };
}

describe("HttpExternalAuditHeadCas", () => {
  it("uses bearer auth, returns immutable heads, and sends deterministic idempotency keys", async () => {
    const service = createService();
    const anchor = new HttpExternalAuditHeadCas("https://audit.example.test", {
      getAccessToken: () => "test-token",
      fetch: service.fetchMock
    });
    const genesis = head("http-log", 1, "a", "b");
    await expect(anchor.read(genesis.logId)).resolves.toBeNull();
    await expect(anchor.compareAndSwap(genesis.logId, null, genesis)).resolves.toBe(true);
    const restored = await anchor.read(genesis.logId);
    expect(restored).toEqual(genesis);
    expect(Object.isFrozen(restored)).toBe(true);
    expect(service.requests.every(request => request.headers.get("authorization") === "Bearer test-token")).toBe(true);
    const cas = service.requests.find(request => request.method === "POST");
    expect(cas?.headers.get("idempotency-key")).toMatch(/^[a-f0-9]{64}$/);
  });

  it("returns false for stale CAS and does not overwrite the current head", async () => {
    const service = createService();
    const anchor = new HttpExternalAuditHeadCas("https://audit.example.test", { fetch: service.fetchMock });
    const current = head("stale-http-log", 1, "c", "d");
    const staleReplacement = head("stale-http-log", 1, "e", "f");
    await anchor.compareAndSwap(current.logId, null, current);
    await expect(anchor.compareAndSwap(current.logId, null, staleReplacement)).resolves.toBe(false);
    await expect(anchor.read(current.logId)).resolves.toEqual(current);
  });

  it("rejects invalid transitions before making a network request", async () => {
    const service = createService();
    const anchor = new HttpExternalAuditHeadCas("https://audit.example.test", { fetch: service.fetchMock });
    await expect(anchor.compareAndSwap("bad-transition", null, head("bad-transition", 2, "a", "b")))
      .rejects.toThrow(/Genesis/);
    expect(service.requests).toHaveLength(0);
  });

  it("does not convert transport failures into CAS conflicts or retry ambiguous writes", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("connection reset"));
    const anchor = new HttpExternalAuditHeadCas("https://audit.example.test", { fetch: fetchMock });
    await expect(anchor.compareAndSwap("ambiguous-http", null, head("ambiguous-http", 1, "a", "b")))
      .rejects.toBeInstanceOf(HttpExternalAuditHeadError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed successful responses and server failures", async () => {
    const malformedFetch: typeof fetch = async () => Response.json({
      head: { logId: "malformed", entryCount: "one", checkpointHeadDigest: "x", receiptHeadDigest: "y" }
    });
    const malformed = new HttpExternalAuditHeadCas("https://audit.example.test", { fetch: malformedFetch });
    await expect(malformed.read("malformed")).rejects.toThrow(/malformed/);

    const unavailableFetch: typeof fetch = async () => new Response(null, { status: 503 });
    const unavailable = new HttpExternalAuditHeadCas("https://audit.example.test", { fetch: unavailableFetch });
    await expect(unavailable.read("unavailable")).rejects.toMatchObject({ status: 503 });
  });

  it("requires HTTPS outside loopback and rejects embedded credentials", () => {
    expect(() => new HttpExternalAuditHeadCas("http://audit.example.test")).toThrow(/HTTPS/);
    expect(() => new HttpExternalAuditHeadCas("http://user:secret@localhost:8080")).toThrow(/credentials/);
    expect(() => new HttpExternalAuditHeadCas("http://localhost:8080")).not.toThrow();
  });
});

runExternalAuditHeadCasConformance("HttpExternalAuditHeadCas", () => {
  const service = createService();
  return {
    anchor: new HttpExternalAuditHeadCas("https://audit.example.test", { fetch: service.fetchMock })
  };
});
