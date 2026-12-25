# Registry audit log and independent head anchoring

This guide describes the application protocol around Shakeflake's immutable registry audit log. The library validates signed records and creates immutable values; it is not a transactional database or an independent trust store.

## Security boundaries

Keep these three objects separate:

1. **Subject registry** — the registry snapshot whose keys and lifecycle events are being audited.
2. **Authority registry** — caller-maintained public keys permitted to sign registry checkpoints and audit-head receipts. Its lifecycle history must be validated and maintained separately from the subject registry.
3. **External head anchor** — the latest signed audit-head receipt digest retained outside the audit log, ideally in a separately controlled store or service.

A SHA-256 digest inside the same mutable log is not an independent anchor. An attacker who can rewrite both the log and its local digest can rewrite the pair. A detached signature authenticates the signed statement under the signer's key; it does not by itself prove that the latest statement has not been rolled back.

## Receipt chain

A `RegistryAuditHeadReceipt` signs:

- a stable caller-generated `logId`;
- the current audit-log `entryCount`;
- the latest `headCheckpointDigest`;
- the predecessor receipt digest (null only for the first receipt);
- `createdAt` and `signerKeyId`.

The receipt chain requires a stable log ID, strictly consecutive entry counts, a changed checkpoint head at each step, chronological receipt timestamps, valid predecessor links, valid signatures, and an authority key with the `registry-checkpoint-signing` purpose.

The timestamp is signer-asserted, not trusted timestamping. Historical checkpoint-signer evaluation remains an explicit policy choice and does not turn signer-controlled time into an independent time proof.

## Genesis

1. Create a genesis registry checkpoint whose predecessor is null.
2. Create the audit log with `createVerificationKeyRegistryAuditLogWithRegistry`.
3. Create the first receipt with `createRegistryAuditHeadReceipt`, using a stable `logId` and no predecessor receipt digest.
4. Compute/obtain the receipt-chain head with `verifyRegistryAuditHeadReceiptChain`.
5. Store the log and receipt, and pin the returned `headReceiptDigest` in an independently controlled anchor.

The external anchor should retain at least the log ID, entry count, latest checkpoint digest, and receipt digest. The receipt itself contains the first three; the receipt digest is calculated by the verifier.

## Append protocol

For each append, the storage adapter should perform the following logical operation:

1. Read the current audit log, complete receipt chain, and independently pinned head receipt digest.
2. Verify the receipt chain with `verifyRegistryAuditHeadReceiptChain`, supplying the pinned digest and expected log ID.
3. Verify that the latest receipt describes the stored log with `verifyRegistryAuditHeadReceiptsAgainstLog`. For historical signer evaluation, pass `evaluateSignerAtCheckpointTime: true` and an explicit effective-time policy where appropriate.
4. Build the next signed checkpoint so its `previousCheckpointDigest` is exactly the verified current checkpoint head.
5. Call `appendVerificationKeyRegistryAuditLogWithRegistryCAS` with the observed checkpoint head and entry count. This rejects stale in-memory snapshots and a checkpoint that extends a different head.
6. Create the next receipt with `createRegistryAuditHeadReceipt`, setting `previousReceiptDigest` to the verified previous receipt-chain head.
7. In **one durable transaction**, compare the persisted log/anchor version against the values read in step 1, then write the extended log, new receipt, and new independently pinned receipt digest.

The database transaction in step 7 is essential. The library's CAS API is an in-memory guard; it cannot coordinate concurrent processes or make storage writes atomic. If the storage compare-and-swap fails, discard the candidate values, reread the latest state, and rebuild the checkpoint and receipt from that state. Do not retry by simply changing predecessor fields on already-signed objects.

## Verification

- Use `verifyRegistryAuditHeadReceiptChain` with `expectedHeadReceiptDigest` from the independent anchor. This detects receipt-chain truncation or rollback relative to that pinned value.
- Use `verifyRegistryAuditHeadReceiptsAgainstLog` to bind the latest signed receipt to the supplied audit log.
- Continue to verify the audit log against the authority registry and trust policy. Receipt verification does not replace checkpoint or subject-snapshot verification.
- Validate the authority registry lifecycle history and manage its trusted state through a separate process. The authority registry itself needs its own independently retained trust anchor if its rollback is in scope.

## Limits

This protocol does not provide a certificate chain, public transparency log, trusted timestamping, hardware-backed key custody, authenticated revocation feed, distributed consensus, or automatic durable storage. The application must define log-ID allocation, key custody, authorization, backup/retention, external anchor access control, transaction isolation, and recovery procedures. If the independent anchor is unavailable, the application must not silently accept an unpinned older receipt chain as current.


## Recovery gate implementation

`@shakeflake/audit-store` exposes `ExternalAuditHeadAnchor` and `loadAuditStateWithExternalAnchor`. Recovery returns local state only if an independently supplied anchor reports the same log ID, entry count, checkpoint head, and receipt head. A missing or mismatched anchor rejects recovery. The gate does not replace cryptographic deserialization and signature verification. It is read-only because SQLite and an external service do not share an atomic transaction by default; append coordination must be designed for the selected external provider.


## Crash-resumable external append protocol

The audit-store package now defines `ExternalAuditHeadCas`, `ExternalAuditAppendJournal`, `commitExternalAnchoredAppend`, and `resumeExternalAuditAppend`. The append protocol durably stages the exact candidate first, advances the independently held head with remote CAS, and then finalizes the local journal. On restart, recovery can distinguish (a) external anchor still at predecessor, where CAS may be retried, (b) external anchor already at candidate, where local finalization is safe, and (c) any divergent state, which fails closed.

The package now includes `SqliteExternalAuditAppendJournal`. Construct it with the same `DatabaseSync` connection used by `SqliteRegistryAuditStore`. It persists one pending operation per log, the complete candidate, a SHA-256 corruption check, and committed-operation IDs. `stage()` atomically checks that the candidate predecessor matches the active local head; an identical stage is idempotent and a conflicting pending operation is rejected. `commit()` atomically updates the audit log and local head, records the committed operation, and removes the pending row. Repeated commits are idempotent. A changed local predecessor leaves the pending row intact and fails closed. The external provider must still implement genuinely atomic CAS; SQLite and the remote service do not share a distributed transaction. Candidate authenticity and signature verification must be established by the caller before staging.


### SQLite external head CAS adapter

`SqliteExternalAuditHeadCas` provides an atomic compare-and-swap adapter backed by a second SQLite database. It validates genesis and append transitions, serializes writers with `BEGIN IMMEDIATE`, and returns `false` when the observed head no longer equals the expected predecessor. Use a separate database connection and preferably a separately managed database from the primary audit store. This is a concrete atomic-CAS adapter for integration and controlled deployments, not an adversarial rollback-resistant trust domain: an administrator able to replace or restore the anchor database can roll it back too. Production rollback resistance still requires independent control, backup/retention, and ideally a remote service or hardware-backed authority. The adapter does not verify checkpoint or receipt signatures; callers must verify candidate contents before coordinating an append.


## External head provider contract and conformance

Every `ExternalAuditHeadCas` provider is required to implement the same observable contract:

- `read(logId)` returns the current immutable head or `null` when the log has no anchored head. An unavailable backend or transport failure must reject; it must never be represented as `null`.
- `compareAndSwap(logId, expected, replacement)` is an atomic operation. It returns `true` only after the replacement is durably committed, and `false` only when the current head differs from `expected`. Backend failures reject and remain distinguishable from ordinary CAS conflicts.
- A genesis transition has a null predecessor and `entryCount === 1`. Every later transition preserves `logId`, increments `entryCount` by exactly one, and changes both signed head digests.
- The replacement's `logId` and the CAS key must match. Malformed heads and invalid transitions are rejected rather than stored.
- Concurrent writers using the same predecessor must have at most one successful CAS. Replaying a stale predecessor must not overwrite the newer head.
- Providers must document their durability, consistency, availability, authentication, and rollback-resistance guarantees. Atomic CAS alone does not imply independent administrative control or rollback resistance.

`tests/helpers/external-audit-head-cas-conformance.ts` provides a reusable Vitest behavioral suite. Each concrete provider should run it in its own test suite in addition to provider-specific persistence, failure-injection, and integration tests. The SQLite adapter runs this suite as well as its file-backed reopen and local-journal integration tests. The HTTP client adapter is paired with a reference SQLite-backed Fetch handler and a Node.js HTTP server adapter described below. Deployment guarantees and identity-provider integration remain the responsibility of the operator.


### HTTP external head CAS provider

`HttpExternalAuditHeadCas` implements the provider contract against a service with this versioned protocol:

- `GET /v1/audit-heads/{logId}` returns `200 { "head": ... }` or `404` when no head exists.
- `POST /v1/audit-heads/{logId}/compare-and-swap` accepts `{ "expected": head | null, "replacement": head }`. It returns `200` or `204` only after durable commit, and `409` only when the predecessor does not match.
- The client sends a deterministic `Idempotency-Key` derived from the exact canonical request body. The service should persist idempotency outcomes and reject reuse of a key with a different body.
- An optional access-token callback supplies a Bearer token for each request. Tokens are not stored by the adapter. Custom headers and a request timeout are configurable.
- HTTPS is mandatory except for loopback addresses used in local development and tests. Query strings, fragments, and embedded URL credentials are rejected.

The server implementation is not included: deploying this adapter requires a separately operated service that enforces the CAS transaction, durable acknowledgements, authentication/authorization, per-log isolation, request validation, and idempotency-key semantics. A `409` is a normal concurrency conflict; transport errors, timeouts, and other HTTP failures reject. A timeout after a POST is ambiguous, so the client deliberately does not retry writes automatically. The caller must use `resumeExternalAuditAppend()` to read the current head and safely decide whether to finalize or retry. The HTTP adapter does not authenticate signed checkpoint/receipt payloads or establish rollback resistance by itself.


### SQLite-backed HTTP service implementation

`SqliteHttpAuditHeadService` is the reference server-side implementation for the HTTP external-head protocol. It accepts a Fetch `Request` and returns a Fetch `Response`, so it can be mounted by a Node HTTP adapter or another Fetch-compatible runtime. The host supplies a `DatabaseSync` connection and an authorization callback. The callback must authenticate the caller and enforce read/write access for the requested log; the service invokes it before reading a head or looking up an idempotency result.

For CAS requests, the service validates the route, method, idempotency key, bounded JSON body, exact payload shape, and one-step head transition. It then enters `BEGIN IMMEDIATE`. The head comparison/update and persisted idempotency outcome (including stale 409 outcomes) are committed in the same transaction. Idempotency records are scoped by principal ID, log ID, and key. Repeating the same key and body replays the original result; reusing the key with a different body returns 409. A failed transaction leaves neither a changed head nor a success result.

The service returns 204 only after SQLite commits the head and idempotency row. A stale predecessor returns 409. Read requests return 200 with the head or 404 when no head exists. Authentication and authorization failures return 401/403. The handler does not open a listening socket, terminate TLS, implement a token system, or supply a production identity provider. The host must provide those controls, rate limiting, database lifecycle and backups, and independent rollback-resistant retention where required. The SQLite file is not a rollback-resistant anchor against an administrator able to replace or restore it. The service does not validate checkpoint or receipt signatures; the caller must verify candidate authenticity before asking the client-side append coordinator to advance an external head.


The service sets `PRAGMA synchronous = FULL` on its supplied connection before creating tables, so SQLite requests a full synchronization before acknowledging committed writes. Actual durability still depends on the filesystem, storage hardware, and host environment. Idempotency outcomes are retained indefinitely by default; operators must not prune them earlier than the maximum retry/recovery horizon, or old ambiguous requests may no longer be safely replayable.


### Node.js HTTP listener adapter

`createNodeHttpAuditHeadServer(service, options)` bridges the Fetch handler to Node's `node:http` server. It returns a `Server` without calling `listen()`; the host controls binding, TLS termination, reverse-proxy trust, graceful shutdown, connection limits, and process lifecycle. The bridge converts incoming request streams to Fetch request bodies, filters hop-by-hop headers, forwards the handler's status and headers, and returns a generic non-disclosing 500 response if the handler or bridge fails. The optional error callback must not log authorization headers, bearer tokens, or other secrets. The default internal request origin is synthetic and is not derived from the untrusted Host header.

The adapter is an HTTP transport bridge, not a TLS server. Production deployments must terminate TLS at a correctly configured trusted edge or use a separately managed HTTPS server. If a reverse proxy is used, its forwarded headers must not be trusted unless that proxy is explicitly within the deployment trust boundary.

### Bearer authentication and authorization boundary

`createBearerAuditHeadAuthorizer` composes two host-provided operations: `authenticate(token, request)` must validate the token's signature or opaque-token lookup, issuer, audience, expiry, and revocation; `authorize(principal, logId, action)` must enforce per-log read/write permissions. The helper does not issue tokens, parse JWTs, or implement cryptography. It passes only the authenticated principal ID to the SQLite service for idempotency scoping. Missing or invalid credentials map to 401, denied permissions map to 403, and exceptions from either identity provider propagate to the service's 503 unavailable response. The authorization callback runs before idempotency lookup, so revoked or newly unauthorized callers cannot replay prior outcomes.

The HTTP route treats each decoded `logId` as a single path segment; identifiers containing `/` are rejected. Use opaque IDs or encode hierarchical identity into a slash-free stable identifier.


### SQLite multi-connection contention and recovery behavior

Each SqliteHttpAuditHeadService configures PRAGMA busy_timeout on its supplied connection (default 5 seconds; configurable from 0 to 60 seconds). Writes continue to use BEGIN IMMEDIATE, so competing service instances connected to the same SQLite database serialize their write decisions. If a lock remains unavailable after the configured wait, the service returns 503 database_busy with Retry-After: 1; clients may retry with the same idempotency key and identical request body. The service does not automatically retry a write whose outcome may be ambiguous.

The service also validates stored head rows before returning them, rather than assuming that a database file is always internally valid. Tests cover two independent SQLite connections competing for the same predecessor, explicit lock contention, and rejection of malformed persisted rows. This is connection-level SQLite coordination. It does not establish multi-region consensus, protect against restoring an older database copy, or remove the need for an independently controlled audit-head anchor.


### Abrupt process termination and principal identity validation

The SQLite HTTP service keeps the audit-head mutation and its idempotency outcome inside one SQLite write transaction. A process-termination regression test opens a write transaction in a separate Node.js process, writes an uncommitted head row, and terminates that process before commit. Reopening the database through the service must recover the database without exposing the uncommitted head or an idempotency outcome. This validates SQLite transaction recovery for the tested local filesystem/runtime; it is not a power-loss certification, filesystem durability guarantee, or substitute for backups and independent external-head retention.

Authenticated principal identifiers are bounded to 256 characters and reject ASCII control characters before they can become part of the idempotency key scope. Bearer token verification and token/key rotation remain delegated to the host-provided authentication callback, which is invoked for every request; the service does not cache token validity or implement token issuance.


### Idempotency retention maintenance

The HTTP service exposes an explicit, bounded `pruneIdempotencyRecords(olderThan, limit)` maintenance operation. It deletes only rows strictly older than the caller-supplied timestamp, in deterministic batches of at most 10,000 rows, within a SQLite write transaction. No automatic expiry or background pruning is performed. Operators must set the cutoff beyond the maximum supported client retry and crash-recovery horizon; pruning earlier can cause a replay to be treated as a stale predecessor instead of returning its original stored outcome. The service does not infer a safe retention period because that depends on deployment retry policies and operational recovery procedures.


### SQLite service health and operational statistics

`SqliteHttpAuditHeadService.healthCheck()` runs SQLite's bounded `PRAGMA quick_check(1)` and verifies that the two service tables and the idempotency-retention index exist. It returns only `healthy/unhealthy` plus integrity/schema status enums; database exception text is not exposed. This is an operational diagnostic, not a full forensic integrity proof or a replacement for restore testing.

`getStatistics(logId?)` reports the number of audit heads, idempotency outcomes, and oldest/newest idempotency timestamps, optionally scoped to one log. It deliberately excludes principal IDs and idempotency keys. Statistics are a point-in-time observation and are not a transactionally consistent snapshot across concurrent writers.


### Online backup and restore verification

The audit-store package exports `backupSqliteDatabase(source, destinationPath)`. It uses the native `node:sqlite` online backup API, then opens the destination read-only and requires `PRAGMA quick_check(1)` to return `ok` before reporting success. The returned result includes the destination path and copied page count. The destination file is never overwritten: publication uses an atomic same-filesystem hard-link create-if-absent operation, and an existing destination causes the call to fail.

A verified backup is not a complete disaster-recovery plan. Operators remain responsible for encryption, access controls, off-site replication, retention, monitoring, and periodic restore drills. A successful quick check verifies SQLite structural integrity, not the authenticity or semantic correctness of audit records. The native backup API requires Node.js 22.16.0 or later, so the workspace engine minimum is now `>=22.16.0`.


### SQLite backup manifests and restore verification

`backupSqliteDatabase(source, destinationPath, manifestPath?)` creates the online backup, runs SQLite `quick_check(1)`, computes a streaming SHA-256 digest of the completed database file, and writes a versioned JSON sidecar manifest. The default manifest path is `<destinationPath>.manifest.json`. The sidecar is written to a unique temporary file, synced, and published with the same atomic create-if-absent operation only after the database has been published. Existing destination and manifest paths are never replaced. If database publication succeeds but manifest publication collides or fails, the database remains unmanifested and verification fails closed; operators must inspect it rather than treating it as a generation. Temporary files are created beside their respective destinations because hard-link publication requires the same filesystem. `verifySqliteBackup(destinationPath, manifestPath?)` reads the sidecar through one bounded file descriptor, rejects symlinks/non-regular entries and ordinary path mutation during the read, validates the exact manifest schema, recomputes the file digest, and reruns SQLite integrity validation; callers should invoke it before opening a backup for restoration. A digest detects accidental corruption or changes when the manifest is trusted, but it is not a signature: storing the database and manifest under the same administrative control does not prevent an attacker from replacing both. Keep the manifest or a signed digest in an independently controlled location when hostile modification is in scope. A crash or manifest-name collision after database publication can leave an unmanifested database; verification fails closed rather than treating an older manifest as current.


### SQLite backup generations and retention

`listSqliteBackupGenerations(directoryPath, { prefix? })` provides an unlocked point-in-time inventory of matching generation files, newest first. Each result includes the generation ID, paths, file size when available, and either a verified manifest or an invalid status with a diagnostic. Corrupt, incomplete, and unmanifested files are reported rather than silently omitted. It can observe a generation while retention is changing it. `listSqliteBackupGenerationsConsistent(directoryPath, { prefix? })` acquires the directory/prefix rotation lock and fails fast if another cooperating operation holds it; its inventory is stable relative to cooperating rotations. Acquiring this lock may create the lock directory and its parent directory. `SqliteRecoveryManager.inspect()` uses the consistent listing, although its restore-journal and lock diagnostics are still separate point-in-time observations.

`createSqliteBackupGeneration(source, directoryPath, options?)` creates a uniquely named database generation and sidecar manifest in the selected directory. It verifies the new generation with `verifySqliteBackup()` before considering any retention work. The default prefix is `shakeflake`; callers can provide a filesystem-safe prefix. Retention is disabled unless a positive `retain` count is supplied (bounded to 10,000). When enabled, the newest verified generations are kept and only older generations with valid manifests, matching SHA-256 digests, and successful SQLite integrity checks are eligible for removal. Corrupt, incomplete, or unmanifested files are preserved for operator inspection and do not count toward the retention limit. Cleanup removes the database before its manifest. If database removal fails, the manifest remains beside the intact backup; if manifest removal fails after database removal, only an orphan sidecar remains and cannot validate a missing database. Inventory reports a matching sidecar without its database as an invalid orphan-manifest entry and preserves it for operator inspection; it is not automatically pruned. Failures are reported as an `AggregateError` containing per-generation `SqliteBackupGenerationRemovalError` details (generation ID, failed stage, database-removal state, and original filesystem cause); an already-absent manifest after database removal is treated as completed cleanup. a later inventory reports remaining database candidates as invalid. If backup creation or its initial verification fails, published candidate files are preserved for inspection: create-only publication means a collision may refer to a file not owned by the current operation, and a database published before manifest publication fails is retained as unverified evidence. Such candidates are reported as invalid rather than treated as generations. A successful backup is not deleted when retention fails. Concurrent rotations targeting the same directory/prefix are serialized by a fail-fast cooperative filesystem lock. A stale lock requires explicit operator recovery; this is local-filesystem coordination, not distributed locking. Generation rotation is local filesystem retention only: it does not provide off-site replication, encryption, independent manifest anchoring, or power-loss durability guarantees.

### SQLite backup publication interruption states

Backup generation publication has two independently published entries: the database and its manifest. The implementation publishes the database first, then the manifest, using same-filesystem hard links with create-if-absent semantics. The following table describes filesystem states that can remain if a process stops between operations. Child-process interruption tests currently exercise the database-staging window, the database-published-before-manifest window, and the manifest-staging window after database publication, and the post-manifest-link/pre-staging-unlink window using forced process termination; the remaining rows are operation-order models, not claims that every state has been produced by a process-kill test.

| Interruption boundary | Possible remaining entries | Inventory interpretation |
| --- | --- | --- |
| While the online backup is writing, or before database publication | Database staging file only (possibly incomplete) | Temporary-file diagnostic; no verified generation |
| After database hard-link creation, before staging-name unlink | Published database and database staging name referring to the same inode | Database candidate remains unverified until a matching manifest is published and verification succeeds |
| After database staging-name unlink, before manifest publication | Published database without a manifest | Invalid/unmanifested candidate; preserve for operator inspection |
| During manifest write or sync | Published database plus manifest staging file | No verified generation; preserve both candidates |
| After manifest hard-link creation, before manifest staging-name unlink | Published database and manifest plus a manifest staging name referring to the same inode | Verify the published pair; the staging alias is diagnostic residue, not a second generation |
| After manifest staging-name unlink | Published database and manifest | Verify the pair before restore or retention eligibility |

The ordinary exception path attempts to remove staging names, but a process termination does not execute that cleanup. In addition, failure to unlink a staging name after its hard link has been published is deliberately non-fatal: the published entry remains authoritative and the same-inode staging alias may survive even after the backup operation succeeds. Therefore, same-file in the temporary-file inventory is not by itself evidence of an incomplete generation. Conversely, different-file, absent, non-regular, and unavailable are only point-in-time observations; none authorizes cleanup or establishes generation validity. Generation validity still depends on the database/manifest pair passing manifest validation, digest verification, and SQLite integrity checks. Unmanifested databases and orphan manifests remain visible as invalid entries and are not retention candidates.


### Restore parent-directory symlink handling

Before acquiring the target lock, restore, rollback, and recovery resolve the relevant existing parent directories with `realpath`, retaining final entry names without following them. The resolved target path is then used consistently for the operation lock and every journal, staging, rollback, and cleanup path; the locked implementation does not resolve it again. Read-only restore-state inspection also reports the resolved target and journal paths. Journal validation binds staging and rollback paths to the target's exact directory and UUID token. This prevents a later retarget of the original parent symlink from redirecting operations through that alias. It does not pin the resolved directory object with a directory descriptor: renaming or replacing that physical directory, or hostile concurrent namespace mutation, remains outside the guarantee. Deployments must keep these directories access-restricted and quiescent.

### Staged SQLite backup restoration

`restoreSqliteBackup(backupPath, targetPath, manifestPath?)` first verifies the source backup's exact manifest schema, SHA-256 digest, and SQLite `quick_check(1)`. It copies the backup to a unique staging file in the target directory, verifies the staged bytes against the exact manifest snapshot already validated at the start of the operation, and only then begins target replacement. It does not re-read the manifest path for this second check, avoiding a manifest-substitution race between initial verification and staging. Existing `-wal` or `-shm` sidecars cause a fail-closed refusal because the main database file alone may not represent the complete state. The existing target, if present, must be a regular file (symlink targets, including dangling symlinks, are rejected) and is renamed to a unique rollback path after checking that the generated destination has no filesystem entry; the staged file is then atomically renamed into place and checked again. Recovery similarly checks that generated conflict destinations are absent before moving an unexpected target occupant. Before digest or SQLite validation, recovery requires rollback candidates to be regular files according to `lstat`; symlinks are rejected without following them, even if their referents are valid SQLite files. An existing target is accepted as an installed database only when it is a regular file. If it is an unexpected occupant (including a symlink or directory) and a rollback candidate exists, recovery renames the occupant itself to a unique conflict path without following it, then installs the validated rollback. Without a rollback candidate, a non-regular target yields `manual-intervention` and remains untouched. These lstat-based prechecks prevent ordinary pre-existing destination collisions, including dangling symlinks, but are not an atomic no-replace rename primitive and do not protect against a hostile process racing the checks; the filesystem must remain quiescent and operations serialized. Crash-boundary interpretation is phase-independent where filesystem evidence is stronger: if the target has already been renamed to the rollback path while the journal still says `prepared`, recovery validates and reinstalls that rollback database; if the staged backup has already become the target while the journal still says `previous-moved`, recovery verifies the target against the journaled manifest and completes the restore while retaining the rollback file. These states cover interruption between a successful rename and its subsequent journal phase update. The journal phase records the last published metadata state, not necessarily the last filesystem operation that completed.

The journal is written as newline-terminated JSON to a unique `wx` temporary file and atomically renamed over the journal path; a process interruption before that rename leaves the prior journal authoritative (or, during initial creation, leaves the target untouched). On success, the previous database is retained at the returned `rollbackPath` for operator-controlled cleanup or rollback. The operation writes a target-bound `*.restore-journal.json` sidecar with prepared, previous-moved, and installed phases before/after the rename boundaries. If the install/verification/journal-update sequence fails, the restore call leaves the journal and candidate files intact rather than attempting an additional best-effort rollback inline; callers use explicit recovery to reconcile the durable state. Recovery also recognizes a valid prior target restored before a journal-cleanup failure. `recoverSqliteBackupRestore(targetPath)` reconciles an interrupted operation: it accepts an installed target only when its bytes match the journaled backup manifest and SQLite integrity passes; otherwise it restores a retained prior target only after that rollback candidate passes SQLite integrity validation, or returns `manual-intervention` without guessing. An invalid rollback file or directory occupant produces a non-mutating manual-intervention result: the target, rollback candidate, staged file, and journal are preserved for operator review. If target removal or rollback rename itself fails, recovery also returns `manual-intervention` while preserving the journal and any remaining rollback/staged files, allowing an operator to repair the filesystem condition and retry. A pre-install journal with the original target still in place is safely abandoned. When no valid journal exists, `recoverSqliteBackupRestore` also removes only regular files matching the exact generated UUID-scoped staging/journal-temporary naming patterns. Symlinks and other non-regular entries that happen to use generated-looking names are not followed or removed. If a journal exists but is malformed or unreadable, all referenced-looking staging and journal-temporary candidates are preserved for manual review. This cleanup assumes the caller has serialized restores and no restore operation is active. Journal and rename operations are atomic at the filesystem namespace level but are not fsync-backed power-loss durability guarantees. The recovery journal is local filesystem state, not authenticated against a hostile administrator; preserve it with the target and restrict write access. Concurrent restores remain unsupported and must be serialized by the caller. Callers must close every connection/process using the target and serialize restores. This is same-filesystem rename-based replacement, not a transaction spanning active SQLite connections, and it does not provide power-loss certification, directory fsync guarantees, backup authenticity, or automatic recovery if the filesystem itself fails during rollback.


### SQLite recovery manager

`SqliteRecoveryManager(directoryPath, { prefix? })` provides a small orchestration boundary over backup generations and restore recovery. Its read-only `inspect(targetPath?)` returns an immutable point-in-time snapshot containing the generation inventory (including invalid files and their diagnostics) and, when a target is supplied, the target's restore-journal state. `inspectSqliteBackupRestoreState(targetPath)` validates the target-bound journal and reports its phase plus staged/rollback-file existence without changing any files. A missing journal is reported as `none`; malformed or target-mismatched journal data is reported as `invalid`.

Restoration is always explicit: `restoreGeneration(generationId, targetPath)` requires an exact generation ID within the manager's configured prefix and re-verifies that it is eligible before calling the staged restore operation. It never picks the newest generation automatically. `recover(targetPath)` explicitly invokes journal reconciliation; `inspect()` never triggers recovery. Generation creation/retention and manager-driven generation selection use an exclusive filesystem lock; restore and recovery use a separate target-specific lock. These locks coordinate cooperating processes on a shared local filesystem. Lock acquisition is fail-fast. A lock left by a crashed process is never stolen automatically. Inspect it with `inspectSqliteFilesystemLock()`; after confirming out of band that all cooperating processes that may access that lock path are stopped, call `releaseStaleSqliteFilesystemLock()` with the inspected owner token and `confirmation: "all-cooperating-processes-confirmed-stopped"`. The confirmation is an operator attestation, not PID liveness detection. The helper quarantines and revalidates the directory before removal; unexpected state requires manual intervention. Network filesystems may have different atomic-mkdir and durability semantics. Locks do not replace closing target database connections or provide distributed coordination.


## Filesystem sync and restore durability

SQLite backup and restore file transitions now call Node.js file-handle `sync()` before publishing staged manifest/journal files or installing a staged database. After rename/unlink operations, the implementation attempts to sync the containing directory so the namespace update is more likely to survive a system crash. Backup results expose `durability`: `file-and-directory-synced` means all attempted file and directory sync operations completed; `file-synced-directory-sync-unsupported` means file sync completed but at least one directory sync was unavailable on the host filesystem. Other I/O errors are surfaced.

Directory sync support and actual persistence guarantees depend on the operating system, filesystem, mount options, storage hardware, and virtualization layer. The status is an observation of API calls, not a certification against sudden power loss. Restore journal ordering is strengthened, but the API does not claim universal power-loss durability or replace independent backups and operational recovery testing.


## Filesystem operation locks

`withSqliteFilesystemLock(lockPath, operation)` acquires an exclusive directory lock using atomic `mkdir`, writes and syncs an `owner.json` record, executes the operation, then validates the ownership token before removing the owner record and lock directory. A conflicting lock raises `SqliteFilesystemLockError` immediately; it does not wait or steal the lock.

`createSqliteBackupGeneration()` locks the directory/prefix retention scope across generation creation, verification, and pruning. `restoreSqliteBackup()` and `recoverSqliteBackupRestore()` lock the target path so they cannot concurrently mutate the same target. `SqliteRecoveryManager.restoreGeneration()` holds the generation-scope lock while selecting and verifying the generation, then acquires the target lock for restore, preventing retention from deleting the selected generation in between. The plain `listSqliteBackupGenerations()` remains an unlocked point-in-time scan. `listSqliteBackupGenerationsConsistent()` acquires the rotation lock, and `SqliteRecoveryManager.inspect()` uses that variant for its generation inventory; the remaining inspection fields are not captured atomically with it.

Locks are cooperative and scoped to processes sharing a filesystem with reliable atomic directory creation. A process crash can leave a stale lock. Automatic PID-based stealing is intentionally omitted because PID reuse, containers, remote hosts, and permission boundaries make it unsafe to infer ownership. `inspectSqliteFilesystemLock(lockPath)` reports `missing`, `incomplete`, `malformed`, `unreadable`, or `valid` metadata without claiming that the recorded PID is alive or dead. PID liveness is not inferred because PID reuse and process namespaces make that check unreliable. The helper never deletes or repairs a lock. Operators must inspect the lock owner and quiesce all cooperating processes before using the explicit stale-lock release API. If both the protected operation and lock release fail, the helper throws an `AggregateError` preserving both failures. This is not a distributed lock service, and network filesystem behavior must be validated separately.




Staging-file inspection also compares each regular temporary entry's device/inode with the matching final database or manifest path. The `publishedEntryRelation` values (`absent`, `same-file`, `different-file`, `non-regular`, `unavailable`) are point-in-time diagnostic observations only. `same-file` can expose the hard-link publication boundary before temporary-name removal; none of these values proves a complete backup lifecycle state or authorizes automatic cleanup.
