
# SQLite audit store

`@shakeflake/audit-store` provides durable SQLite persistence for the registry audit log and its signed head-receipt chain.

## Runtime

- Node.js 22.13 or newer with the built-in `node:sqlite` module.
- The caller owns the SQLite database connection and key custody.
- No private keys are stored by this package.

## Basic use

```ts
import { DatabaseSync } from "node:sqlite";
import { SqliteRegistryAuditStore } from "@shakeflake/audit-store";

const db = new DatabaseSync("shakeflake-audit.sqlite");
const store = new SqliteRegistryAuditStore(db);

// Persist genesis with expected: null. For later writes, pass the observed
// revision, entry count, and receipt head digest returned by read().
const current = store.read(logId);
store.append({
  logId,
  expected: current
    ? {
        revision: current.revision,
        entryCount: current.entryCount,
        receiptHeadDigest: current.receiptHeadDigest
      }
    : null,
  entryCount,
  checkpointHeadDigest,
  receiptHeadDigest,
  serializedLog,
  serializedReceipts: JSON.stringify(serializedReceiptStrings),
  updatedAt: new Date().toISOString()
});
```

## Atomicity and concurrency

Each append runs under `BEGIN IMMEDIATE`. SQLite serializes writers; the adapter compares the expected revision, entry count, and receipt head inside the same transaction before updating both the audit-log row and the local head row. A stale writer receives `AuditStoreConflictError` and must reload, rebuild the checkpoint and receipt, and sign new values. Do not rewrite predecessor fields on already-signed values.

A transaction failure rolls back both rows. A read rejects a missing or divergent local head row instead of silently accepting the log.

## Recovery and trust boundary

On startup, load the persisted state, deserialize and cryptographically verify the log and receipts with the analyzer APIs, and compare the latest receipt digest with a separately retained expected digest.

The `shakeflake_audit_heads` table is a local consistency guard, not an independent anchor. An attacker or restore operation that replaces the whole SQLite database can roll back both the log and local head. For rollback resistance, retain the latest receipt digest (and log ID / entry count) in a separately controlled service, device, or storage domain. If that external anchor is unavailable or disagrees, fail closed.

The adapter stores already serialized Shakeflake values and does not itself decide authority-key trust, source evidence, or receipt validity.
