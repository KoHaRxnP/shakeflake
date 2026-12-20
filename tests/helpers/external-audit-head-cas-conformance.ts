import { afterEach, describe, expect, it } from "vitest";
import type { ExternalAuditHead, ExternalAuditHeadCas } from "../../packages/audit-store/src/index.js";

export interface ExternalAuditHeadCasTestProvider {
  readonly anchor: ExternalAuditHeadCas;
  close?(): void | Promise<void>;
}

/**
 * Reusable behavioral contract for every ExternalAuditHeadCas provider.
 * Providers must make each compareAndSwap atomic and durable before resolving.
 */
export function runExternalAuditHeadCasConformance(
  providerName: string,
  createProvider: () => ExternalAuditHeadCasTestProvider | Promise<ExternalAuditHeadCasTestProvider>
): void {
  describe(`ExternalAuditHeadCas conformance: ${providerName}`, () => {
    let provider: ExternalAuditHeadCasTestProvider | undefined;

    afterEach(async () => {
      await provider?.close?.();
      provider = undefined;
    });

    async function setup(): Promise<ExternalAuditHeadCas> {
      provider = await createProvider();
      return provider.anchor;
    }

    function head(logId: string, entryCount: number, checkpoint: string, receipt: string): ExternalAuditHead {
      return {
        logId,
        entryCount,
        checkpointHeadDigest: checkpoint.repeat(64),
        receiptHeadDigest: receipt.repeat(64)
      };
    }

    it("starts absent and atomically creates a genesis head", async () => {
      const anchor = await setup();
      const genesis = head("conformance-genesis", 1, "a", "b");
      await expect(anchor.read(genesis.logId)).resolves.toBeNull();
      await expect(anchor.compareAndSwap(genesis.logId, null, genesis)).resolves.toBe(true);
      await expect(anchor.read(genesis.logId)).resolves.toEqual(genesis);
    });

    it("rejects stale predecessors without changing the current head", async () => {
      const anchor = await setup();
      const genesis = head("conformance-stale", 1, "c", "d");
      const replacement = head(genesis.logId, 2, "e", "f");
      await anchor.compareAndSwap(genesis.logId, null, genesis);
      await expect(anchor.compareAndSwap(genesis.logId, null, replacement)).resolves.toBe(false);
      await expect(anchor.read(genesis.logId)).resolves.toEqual(genesis);
    });

    it("permits exactly one-step advancement and rejects replay of the old head", async () => {
      const anchor = await setup();
      const genesis = head("conformance-append", 1, "1", "2");
      const next = head(genesis.logId, 2, "3", "4");
      await anchor.compareAndSwap(genesis.logId, null, genesis);
      await expect(anchor.compareAndSwap(genesis.logId, genesis, next)).resolves.toBe(true);
      await expect(anchor.compareAndSwap(genesis.logId, genesis, head(genesis.logId, 2, "5", "6"))).resolves.toBe(false);
      await expect(anchor.read(genesis.logId)).resolves.toEqual(next);
    });

    it("rejects cross-log keys and malformed transitions", async () => {
      const anchor = await setup();
      const genesis = head("conformance-invalid", 1, "7", "8");
      await expect(anchor.compareAndSwap("different-log", null, genesis)).rejects.toThrow();
      await expect(anchor.compareAndSwap(genesis.logId, null, head(genesis.logId, 2, "9", "a"))).rejects.toThrow();
      await anchor.compareAndSwap(genesis.logId, null, genesis);
      await expect(anchor.compareAndSwap(
        genesis.logId, genesis, head(genesis.logId, 3, "b", "c")
      )).rejects.toThrow();
      await expect(anchor.read("   ")).rejects.toThrow();
      await expect(anchor.read(genesis.logId)).resolves.toEqual(genesis);
    });

    it("serializes concurrent writers from the same predecessor", async () => {
      const anchor = await setup();
      const genesis = head("conformance-race", 1, "d", "e");
      const first = head(genesis.logId, 2, "f", "1");
      const second = head(genesis.logId, 2, "2", "3");
      await anchor.compareAndSwap(genesis.logId, null, genesis);
      const results = await Promise.all([
        anchor.compareAndSwap(genesis.logId, genesis, first),
        anchor.compareAndSwap(genesis.logId, genesis, second)
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      await expect(anchor.read(genesis.logId)).resolves.toEqual(results[0] ? first : second);
    });
  });
}
