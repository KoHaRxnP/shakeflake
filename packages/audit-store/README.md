
# SQLite audit store

`@shakeflake/audit-store` provides durable SQLite persistence for the registry audit log and its signed head-receipt chain.

## Runtime

- Node.js 22.16.0 or newer with the built-in `node:sqlite` module.
- The caller owns the SQLite database connection and key custody. The package's workspace engine minimum is Node.js `>=22.16.0`.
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

The store owns the complete transaction boundary for `append()`: do not call it while the supplied `DatabaseSync` connection already has an active transaction. If `BEGIN IMMEDIATE` cannot start, the call fails before entering its transaction body and leaves any caller-owned transaction untouched. Each append runs under `BEGIN IMMEDIATE`. SQLite serializes writers; the adapter compares the expected revision, entry count, and receipt head inside the same transaction before updating both the audit-log row and the local head row. A stale writer receives `AuditStoreConflictError` and must reload, rebuild the checkpoint and receipt, and sign new values. Do not rewrite predecessor fields on already-signed values. If another connection currently holds SQLite's write lock, `BEGIN IMMEDIATE` can instead fail with a SQLite `BUSY`/`LOCKED` error before the optimistic comparison runs. That is transient database contention, not an `AuditStoreConflictError`; release the competing transaction and retry according to the application's policy. The store does not change the caller-owned connection's busy-timeout configuration.

A transaction failure rolls back both rows. A read rejects a missing or divergent local head row instead of silently accepting the log.

## Recovery and trust boundary

On startup, load the persisted state, deserialize and cryptographically verify the log and receipts with the analyzer APIs, and compare the latest receipt digest with a separately retained expected digest.

The `shakeflake_audit_heads` table is a local consistency guard, not an independent anchor. An attacker or restore operation that replaces the whole SQLite database can roll back both the log and local head. For rollback resistance, retain the latest receipt digest (and log ID / entry count) in a separately controlled service, device, or storage domain. If that external anchor is unavailable or disagrees, fail closed.

The adapter stores already serialized Shakeflake values and does not itself decide authority-key trust, source evidence, or receipt validity.


## Independent-anchor recovery gate

`loadAuditStateWithExternalAnchor(store, logId, anchor)` requires an independently implemented `ExternalAuditHeadAnchor` and rejects missing or mismatched external state. The anchor must be backed by a separately controlled service or storage domain; a second table or file managed with the same SQLite database does not provide rollback resistance. This gate compares external head metadata only. Callers must still deserialize and cryptographically verify the audit log and receipt chain with `@shakeflake/analyzer`.

The interface is deliberately read-only. Updating an external anchor and committing SQLite cannot be made atomic by this local adapter without a distributed transaction. Applications must define an explicit staged append/reconciliation protocol for their chosen external service; a successful SQLite commit does not imply that the external anchor advanced.


## Crash-resumable external append

For an external anchor that supports compare-and-swap, implement `ExternalAuditHeadCas` and a durable `ExternalAuditAppendJournal`. The journal's `stage()` must durably store the complete candidate before returning; `commit()` must atomically promote that staged candidate to the active local log and be idempotent.

Call `commitExternalAnchoredAppend()` for a new append. Its order is: durable local stage, external-head CAS, local finalize. If the process stops between stages, call `resumeExternalAuditAppend()` on startup. Recovery finalizes if the anchor already advanced, retries CAS if it still equals the predecessor, and rejects any third state.

This is a protocol contract, not a concrete journal backend. A journal backed by SQLite must store pending operations transactionally and enforce one pending append per log ID. Never implement the journal in memory if crash recovery is required. The external anchor must enforce CAS atomically on its side.


## Filesystem operation locks

Backup generation/retention and restore/recovery use cooperative local-filesystem locks. Stale locks are never automatically stolen. Use `inspectSqliteFilesystemLock(lockPath)` to inspect metadata; it does not infer PID liveness.

After independently confirming that all cooperating processes that may access this lock path have stopped, an operator can release the exact inspected lock with `releaseStaleSqliteFilesystemLock({ lockPath, expectedOwnerToken, confirmation: "all-cooperating-processes-confirmed-stopped" })`. The owner token prevents acting on a lock that changed after inspection. The implementation atomically quarantines the directory and rechecks its metadata and contents before removal. Unexpected contents are preserved. The confirmation is an operator attestation, not proof of process inactivity; a mistaken confirmation or an unquiesced cooperating writer can permit overlapping operations. Malformed/incomplete locks and failed quarantine restoration require manual intervention.


## SQLite backup generations and retention

`backupSqliteDatabase(source, destinationPath, manifestPath?, options?)` accepts `options.rate` and `options.onProgress`. The rate controls pages per native backup step (default 100); it is a batch-size control, not a wall-clock throttle. The progress callback receives frozen `{ remainingPages, totalPages }` snapshots and must be fast, non-throwing, and must not mutate the source connection. Progress is observational only: Node's backup API does not expose an `AbortSignal`, cancellation handle, or operation timeout. Repeated writes from other connections can restart backup work, so completion time is not bounded by this API. Do not wrap it in `Promise.race()` and then remove the staging file: the underlying native backup may still be writing after the race has settled. If an application needs a hard deadline, it must isolate the backup in a process it can terminate and then inspect/clean up the abandoned staging file through an explicit recovery policy.\n\n`backupSqliteDatabase(source, destinationPath)` uses Node's `node:sqlite` online backup API. The resulting database is structurally consistent, but it is not guaranteed to represent the exact instant the function was called: mutations made through the same source `DatabaseSync` connection while the backup is running may be reflected in the result, and writes from other connections can cause SQLite's backup process to restart. If an application requires a precise logical snapshot, it must coordinate and quiesce source writes for the backup interval; Shakeflake does not acquire an application-level lock on the source connection. The source connection must remain open until the returned promise settles.\n\nBackup creation stages the SQLite database in a uniquely named file beside the destination, checks integrity and syncs it before publishing it with an atomic same-filesystem hard-link create-if-absent operation; the sidecar manifest is published the same way afterward. Existing destination or manifest entries are never replaced: a name collision fails the operation. If the database name is published but manifest publication then fails (including because its name already exists), the database remains unmanifested and must be inspected rather than treated as a verified generation. An abrupt process interruption can leave an unmanifested database or uniquely named staging file, but cannot expose a partially copied database under the final generation filename. Staging files left by abrupt termination are intentionally not deleted automatically. Hard-link publication requires source and destination to reside on the same filesystem; each temporary file is deliberately created beside its destination.


`createSqliteBackupGeneration(source, directoryPath, { prefix?, retain? })` publishes and verifies a new generation before applying optional retention. Omit `retain` to disable pruning. When enabled, pruning considers only generations whose sidecar digest and SQLite integrity both verify; corrupt, incomplete, and unmanifested candidates remain available for inspection. Verified generations are ordered by the manifest creation timestamp, with filesystem modification time as a same-millisecond tie-breaker and generation ID as a deterministic fallback. The generation created by the current call is explicitly protected from pruning even if the system wall clock moves backwards or an older manifest carries a future timestamp.

Retention captures the device/inode identity of each regular database and manifest entry before verification, rechecks both identities after verification, and checks the relevant identity again immediately before each deletion. A replacement observed at any of those checks is preserved and reported as a deletion failure rather than knowingly unlinked. These checks narrow the verification-to-deletion race, but Node's portable path-based `unlink()` is not an atomic compare-and-unlink operation: a non-cooperating actor can still replace an entry in the final interval between the last `lstat` and `unlink`. The cooperative rotation lock does not prevent that actor. Treat the backup directory as trusted, quiescent storage and restrict write access to the Shakeflake service and trusted operators; this is not protection against a hostile process with directory-write access.\n\nDeletion removes the database file before its manifest. If database removal fails, the verification manifest remains beside the intact backup. If manifest removal fails after the database is gone, only an orphan sidecar remains; it cannot be mistaken for a usable generation. Deletion failures are surfaced as a `SqliteBackupGenerationRetentionError`, an `AggregateError` containing per-generation `SqliteBackupGenerationRemovalError` values. Each inner error identifies the generation, failed stage, whether the database was already removed, and the original filesystem error. The outer error also exposes a frozen `removedGenerations` list for generations whose database and manifest are both absent, so callers can reconcile partial progress even though the operation throws. If the manifest is already absent after database removal, cleanup treats that generation as complete. A partially completed retention pass may have removed some older generations before another deletion fails; it does not roll those deletions back.

A sidecar manifest whose matching database file is absent (for example, after interruption between database and manifest deletion) is returned as an invalid orphan-manifest inspection. It is preserved for operator review, is not counted as a usable generation, and is not automatically pruned. Rotation is serialized by a cooperative directory/prefix lock. `listSqliteBackupGenerations()` is an intentionally unlocked point-in-time scan and can observe a generation while retention is changing it. `listSqliteBackupGenerationsConsistent()` acquires the same directory/prefix lock as rotation, returns a stable inventory relative to cooperating rotations, and fails fast if the lock is already held. The consistent scan briefly creates a lock directory and may create its parent directory, so it is not filesystem-side-effect-free. `SqliteRecoveryManager.inspect()` uses the consistent listing; its other diagnostic fields and lock metadata remain point-in-time observations rather than one atomic snapshot.

## SQLite recovery manager

`SqliteRecoveryManager(directoryPath, { prefix? })` provides read-only inventory and explicit restore/recovery operations. Its `inspect(targetPath?)` snapshot includes backup generations (including invalid candidates), the optional target restore-journal state, and read-only lock metadata in `locks.rotation` and, when a target is supplied, `locks.target`. Lock states are `missing`, `valid`, `incomplete`, `malformed`, or `unreadable`. The generation inventory is obtained under the rotation lock, so it is stable relative to cooperating rotations. Restore-journal, rollback-file, and lock metadata are separate point-in-time observations, not one atomic filesystem snapshot. The returned `observation` descriptor makes this contract machine-readable: `consistency` is `component-wise-point-in-time`, `generationInventory` is `rotation-lock-consistent`, and `crossComponentAtomicity` is `false`. `inspectedAt` is the inspection completion timestamp, not a shared timestamp for every component. Consumers must not compare fields as though they were read simultaneously.

The target restore state separates journal syntax from recovery readiness. `restore.status` is `valid` when the journal can be parsed and bound to the inspected target; it does **not** imply that recovery is possible. `restore.recoveryAssessment` is `recoverable` only when the observed target or rollback candidate supports one of the implemented recovery paths and the required SQLite integrity checks pass. It is `manual-intervention` for malformed/unreadable journals or when no supported candidate state can be established, and `not-required` when no journal is present. `recoveryAssessmentReason` explains the observed basis. This is a read-only, point-in-time assessment: it does not acquire the target-operation lock, reserve artifacts, guarantee a later recovery, or defend against concurrent namespace changes. `stagedExists` and `rollbackExists` report path presence, not file validity; a staged file alone never authorizes recovery.
 Inspection briefly acquires a rotation lock to protect the inventory; a concurrent rotation causes a fail-fast lock error, so lock metadata is not returned for that failed inspection. To inspect target-lock metadata while the generation inventory is stable, retry after the rotation releases its lock. A `valid` owner record does not establish whether its process is active or stale; never infer liveness from the PID.

`restoreGeneration(generationId, targetPath)` requires an exact verified generation ID and never chooses a backup automatically. `recover(targetPath)` explicitly reconciles an interrupted restore; inspection never performs recovery. Generation selection is protected from concurrent retention, while target restore/recovery uses a separate target lock. Stale locks require out-of-band confirmation that all cooperating processes are stopped before the explicit stale-lock release API is used.



### Retained rollback file inventory

When `inspect(targetPath)` receives a target, its `rollbackFiles` field lists matching retained rollback databases. Each candidate is checked with SQLite `quick_check(1)`; valid candidates also receive a freshly computed SHA-256 digest and byte size. This is a read-only, point-in-time inventory. The digest is an observation, not a previously anchored expected value, and SQLite integrity does not prove that a candidate is the historically correct prior database. Invalid candidates are reported and preserved. No rollback file is automatically restored or deleted. A later `rollback(targetPath, rollbackPath)` does not trust that earlier status or digest: under the target-operation lock it rechecks that the selected path is a regular file, recomputes its digest, and reruns SQLite integrity validation before creating any restore manifest or changing the target. If the candidate was replaced or corrupted after inspection, rollback fails before target mutation; the inventory must be refreshed to observe the new state. This closes ordinary stale-inspection use, but does not prevent a non-cooperating process from racing filesystem changes after validation.


### Explicit rollback

`rollback(targetPath, rollbackPath)` restores one exact target-bound rollback filename; it never chooses a candidate from the inventory. The source must be a target-bound rollback filename containing an RFC 4122 version-4 UUID, beside the target, and must pass SQLite `quick_check(1)`. The operation computes a temporary digest manifest and delegates installation to the existing staged restore journal under the target operation lock. The selected source file is retained. If a current target exists, it is preserved as a new rollback file. The normal restore journal recovery procedure applies if the process is interrupted. During recovery, an unexpected target occupant is never unlinked: it is first renamed to a fresh `target.recovery-conflict-<uuid>.sqlite` path and retained before the validated rollback candidate is installed. If installation then fails, the journal and remaining candidate stay available for a later retry; the preserved conflict file requires operator review. This proves structural integrity and byte consistency for this operation, not historical authenticity or semantic correctness. Recovery also handles the boundary where the retained rollback database has already been installed but the process stops before journal cleanup: on the next run, it validates the target, removes only the journal-associated staging artifact, and clears the stale journal. The corresponding test simulates this exact on-disk state.


When recovery finds that the installed target already matches the restore manifest, that target is sufficient to complete the restore even if the retained rollback entry is corrupt or is not a regular file. In that case recovery preserves the rollback artifact, returns `status: "completed"` with `rollbackPath: null`, and sets `reason` to an explicit warning. A non-null `rollbackPath` in a completed result is therefore reserved for a retained candidate that passed an independent SHA-256 stability check and SQLite integrity validation. This does not establish that the rollback is historically authentic; it establishes only that it is a structurally valid retained database.

Restore recovery validates rollback candidates with `lstat` before digest or SQLite checks; symlinks are never accepted as rollback databases. An existing target is considered an installed database only if it is a regular file. If it is an unexpected occupant (including a symlink or directory) and a valid rollback candidate exists, recovery renames that occupant itself to a unique conflict path without following it, then installs the rollback. Without a rollback candidate, a non-regular target returns `manual-intervention` and is preserved. Rollback candidates are checked with `lstat` at operation time and must be regular files; a symlink with a matching filename is rejected. This narrows filesystem-object substitution but does not prevent a non-cooperating process from modifying a regular file concurrently; deployments must keep rollback storage quiescent during operations. Restore targets that already exist must likewise be regular files; dangling or live symlink targets are rejected rather than silently replaced. Generated rollback and recovery-conflict destinations are checked for any existing filesystem entry (including dangling symlinks) before rename, so ordinary pre-existing name collisions fail closed. These checks are not atomic no-replace rename primitives and do not defend against a hostile process racing the checks; the filesystem must remain quiescent and operations must be serialized.


Rollback digest manifests and restore-journal temporaries use exclusive `wx` creation; restore staging copies use `COPYFILE_EXCL`. Cleanup only unlinks a temporary file after its exclusive creation has succeeded, so a pre-existing name collision is never treated as an owned temporary. If creation fails after leaving a partial file, it is conservatively retained as an orphan for later inspection/recognized cleanup. Interrupted rollback operations can leave their uniquely named temporary digest manifest if the process exits before the ordinary `finally` cleanup. A runtime failure in that best-effort `finally` unlink is also suppressed so it does not replace the primary restore result. If the shared orphan scan could not unlink the manifest but the `finally` retry succeeds, that retry also syncs the containing directory; a sync failure remains best-effort and does not mask the restore result. Explicit restore recovery removes only matching RFC 4122 version-4 UUID temporary manifests after establishing that no journal exists or after safely reconciling a journal. Unrelated files and invalidly named candidates are left untouched. A truncated or malformed restore journal returns `manual-intervention`; recovery does not guess the intended phase or delete the target, staged file, rollback candidate, or journal. The operator must inspect and reconcile those artifacts explicitly. Initial journal publication uses a synced same-directory temporary file and an atomic no-replace hard-link publication, so an existing journal cannot be overwritten even if it appears after the preliminary existence check. Later phase updates atomically replace the journal only after the new temporary contents are synced. Recovery always treats the final journal path as authoritative; a UUID-named phase-update temporary file left before rename is not interpreted as a committed phase transition. With the target operation serialized, recovery follows the last published phase and removes only the recognized orphan temporary file after successful reconciliation. If the final journal has already been removed, recovery reports `nothing-to-recover`, preserves the installed target and retained rollback database, and only cleans recognized UUID-scoped temporary files; journal removal is the restore operation's commit boundary. If initial publication reports an error after the link may have succeeded, the staged database is conservatively retained; recovery or operator inspection determines whether it is orphaned.
The journal schema also rejects an impossible cross-field state: `phase: "previous-moved"` requires `hadPreviousTarget: true`, because that phase is published only after an existing target has been moved to its rollback path. A restore that began without a target transitions from `prepared` directly to `installed`; recovery does not infer or repair a contradictory journal.

Restore-journal reads are limited to 64 KiB and use one opened file descriptor. The reader rejects a symlink observed at the journal path, compares the opened file's device/inode and metadata with the directory entry before parsing, and repeats those checks after reading. Invalid UTF-8 is rejected rather than replacement-decoded. These checks detect ordinary symlink use, path replacement, and concurrent writes; they are not an atomic no-follow open and do not defend against a hostile process racing filesystem namespace operations. Keep the journal directory access-restricted and quiescent during recovery.

### Restore parent-directory symlink resolution

Before acquiring the target-operation lock, `restoreSqliteBackup()`, `rollbackSqliteBackup()`, and `recoverSqliteBackupRestore()` resolve the relevant existing parent directories with `realpath`, preserving final entry names without following them. The lock path and all subsequent journal, staging, rollback, and cleanup paths use that same resolved target path; the locked implementation does not resolve it again. `inspectSqliteBackupRestoreState()` also reports the resolved physical target and journal paths. `SqliteRecoveryManager.inspect()` resolves the target once and uses that same path for restore-journal inspection, rollback inventory, and target-lock metadata. Restore journal validation requires the staged and rollback names to match the target's exact directory and UUID token. Retargeting an original parent symlink afterward therefore does not redirect later operations through that alias. This is not a directory-handle-relative transaction: an actor able to rename or replace the resolved physical directory itself can still race path-based operations. Keep these directories access-restricted and quiescent; hostile concurrent namespace mutation remains outside the guarantee.

### Filesystem namespace and TOCTOU boundary

The filesystem locks are cooperative coordination, not mandatory kernel locks. They serialize Shakeflake operations that use the same lock path, but they do not stop another program, administrator, or process from replacing paths or modifying files concurrently. The regular-file checks use `lstat` before opening SQLite, hashing, or moving a candidate; this rejects symlinks and non-regular objects observed at check time, but it is not an atomic check-and-use operation. A non-cooperating actor can still race a path replacement between validation and use, or alter a regular file while it is being read.

Likewise, ordinary Node.js path-based `rename` operations do not provide a portable no-replace rename primitive for every supported filesystem object. UUID destination names make accidental collisions extraordinarily unlikely, but are not a security boundary against an actor able to pre-create or manipulate entries in the target directory. The implementation therefore does **not** claim resistance to hostile concurrent filesystem mutation.

For reliable operation, place the target, journal, staging files, rollback files, and lock directory in a directory whose write access is restricted to the Shakeflake service and trusted operators. Quiesce all other writers for the full backup/restore/recovery operation, close every SQLite connection to the target, and use a filesystem with documented local rename and locking semantics. Do not treat a successful `lstat`, digest check, SQLite `quick_check`, or cooperative lock as proof that the namespace remained unchanged afterward. If hostile local users or concurrent path mutation are in scope, isolate the storage behind a dedicated service or stronger OS-level access boundary rather than relying on this library's filesystem protocol.

### Stable file-descriptor hashing

SHA-256 hashing opens the candidate once and reads through that file descriptor rather than reopening the pathname for a stream. It compares the opened file's device/inode with the directory entry before reading, then checks identity, size, modification time, and change time again afterward. This detects ordinary path replacement and concurrent writes during the digest operation and rejects non-regular files. It narrows, but does not eliminate, hostile filesystem races: metadata checks are not a kernel-enforced immutable snapshot, and SQLite's subsequent `quick_check` still opens the database by pathname. Keep the storage directory access-restricted and quiescent as described above.



### Stable digest bracketing for SQLite integrity checks

Before running SQLite's path-based `PRAGMA quick_check(1)`, validation computes a SHA-256 digest through an opened file descriptor; it computes the digest again afterward and requires the bytes to match. Where a trusted manifest or previously captured candidate digest exists, the pre-check digest must also match that expected value. Restore staging, manifest verification, rollback recovery, and rollback-file inspection use this check to bind the structural integrity result to the expected bytes across the check interval.

This detects ordinary replacement or mutation during `quick_check`, but it does not turn the pathname-based SQLite open into a descriptor-bound operation or provide an immutable filesystem snapshot. A hostile actor can still race namespace changes outside the bracket, and the final check is not a kernel-enforced lock. Keep storage access-restricted and quiescent; this is defense in depth, not hostile-local-actor protection.


### Descriptor-bound SQLite verification: API investigation

The current implementation deliberately does not claim that Node's built-in SQLite integrity check is bound to the same operating-system file descriptor used for hashing.

The supported `node:sqlite` constructor accepts a database path as a string, Buffer, or URL; it does not accept a Node `FileHandle` or an already-open OS descriptor. SQLite's underlying `sqlite3_open_v2()` interface likewise accepts a filename and optional VFS name, not a file descriptor. A true descriptor-bound implementation would therefore require a custom SQLite VFS/native integration (or a platform-specific mechanism), neither of which is part of this portable Node.js package today.

SQLite URI filenames do not solve this: their path still names a file for the VFS to open. In particular, `immutable=1` is not a safe substitute for descriptor binding. It tells SQLite that the underlying file cannot change and causes SQLite to skip file locking and change detection; using it when the file can change may produce incorrect results or corruption errors.

Node's `database.serialize()` and `database.deserialize()` APIs are not a compatible fallback for this package's declared Node.js `>=22.16.0` runtime: the documented APIs were added in Node.js v26.1.0. They operate on an in-memory database representation and do not make the existing path-based backup/restore operations descriptor-bound.

Accordingly, Shakeflake retains the portable digest-before / path-based `quick_check` / digest-after defense-in-depth check and documents its residual race. Do not add a Linux-only `/proc/self/fd` workaround or `immutable=1` shortcut to the cross-platform default. A future stronger implementation should be a separately designed native/VFS adapter with explicit platform support and conformance tests.

References:
- Node.js SQLite constructor and supported path types: https://nodejs.org/api/sqlite.html#new-databasepath-options
- Node.js SQLite serialize/deserialize version history: https://nodejs.org/api/sqlite.html#databaseserializedbname and https://nodejs.org/api/sqlite.html#databasedeserializebuffer-options
- SQLite open API and VFS parameter: https://www.sqlite.org/c3ref/open.html
- SQLite URI paths and immutable semantics: https://www.sqlite.org/uri.html


Lock inspection uses `lstat` to require a real lock directory and a regular `owner.json` file; symbolic links and other filesystem objects are rejected. It opens the owner file once, reads through that handle, and compares file identity and metadata before and after the read. This narrows ordinary owner-file substitution and mutation races but remains a point-in-time inspection, not an atomic filesystem snapshot or protection against a hostile process that can concurrently mutate the parent directory.


### Recovery-manager lock ordering

The recovery manager uses one lock order for the only operation that needs both scopes: `restoreGeneration()` acquires the configured backup-generation rotation lock first, then delegates to `restoreSqliteBackup()`, which acquires the target-operation lock. Both locks are fail-fast rather than waiting locks. If the target lock is already held, restore fails and the outer rotation lock is released; it does not wait while holding the generation scope. `rollback()` and `recover()` delegate directly to their target-locked operations and acquire no rotation lock. No manager operation acquires the rotation lock while already holding a target lock, so the manager does not introduce an inverse nested-lock order.

A lock conflict is an operation failure, not a queued retry. The caller may retry after the conflicting cooperating operation has completed. Restore/recovery journal state remains the retry authority after an interrupted mutation; callers should invoke explicit recovery before starting another restore when a journal is present. This ordering does not coordinate non-cooperating processes or provide distributed locking.

### Recovery retry after an installation rename error

The recovery protocol preserves both sides when it has already moved an unexpected target to a conflict path but the subsequent rollback-to-target rename fails. The journal and rollback candidate remain available; the unexpected target is retained under a UUID-scoped conflict filename. After the underlying filesystem error is resolved, a second recovery validates and installs the rollback candidate, retains the conflict copy, and clears the journal. This is tested with an injected `EIO` on the rollback installation rename. It validates application-level retry behavior for that failure boundary, not power-loss durability or arbitrary filesystem failures.


### Restore journal write-failure recovery

Restore journal transitions are tested with injected filesystem errors at each publication boundary. If initial `prepared` journal publication fails before the final journal exists, the target remains unchanged and the staging file is conservatively left for explicit recovery; a subsequent no-journal recovery removes only the recognized UUID-scoped staging artifact. If publishing `previous-moved` fails after the old target has moved to its rollback path, the last published `prepared` journal remains authoritative and recovery validates and reinstalls the retained original database. If publishing `installed` fails after the verified replacement has reached the target, the last published `previous-moved` journal remains authoritative; recovery recognizes the target by the exact backup manifest digest and SQLite integrity, completes the restore, and retains the prior database. These tests exercise application-level write/rename failure boundaries and retry behavior, not arbitrary power-loss durability or hostile concurrent filesystem mutation.




The restore rename boundaries also distinguish directory-sync failures immediately after each database move. If syncing the original target-to-rollback rename fails, the journal remains at `prepared` while the original database is at the rollback path; recovery validates and restores that original database. If syncing the staged-replacement-to-target rename fails, the journal remains at `previous-moved`; recovery recognizes the installed replacement by manifest digest and SQLite integrity, completes the restore, and retains the original rollback database. These are injected application-level sync failures and retry tests, not a universal power-loss durability guarantee.



Recovery itself also handles a directory-sync failure after installing the retained rollback database. The first recovery reports `manual-intervention` with the journal and staged candidate still present; because the rollback rename has already happened, a later recovery validates the restored target in the `prepared` state, removes the stale journal and staged file, and returns `rolled-back`. A subsequent recovery is idempotent. This is an application-level retry boundary, not a power-loss durability guarantee.

The final restore-journal removal boundary distinguishes two failures. If unlinking the final journal fails, the journal remains authoritative (normally at phase `installed` or the last successfully published recovery phase), and a later explicit recovery reconciles the already-installed target or retained rollback state. If journal unlink succeeds but the subsequent containing-directory sync fails, the journal is already absent: the restore has crossed its logical commit boundary even though the initiating call reports a durability error. The installed target and retained rollback file are preserved; a later recovery reports `nothing-to-recover` and performs only recognized orphan cleanup. Callers must not interpret every thrown restore error as proof that the target was unchanged; after an ambiguous post-commit error, inspect the target and invoke explicit recovery before retrying a new restore. The injected tests cover both unlink failure before commit and directory-sync failure after journal removal. They do not establish universal power-loss durability.

### Recovery cleanup failures

Recovery treats staging-file and recognized orphan-temporary deletion as best-effort housekeeping after it has established a safe database state. A transient failure deleting the journal-associated staged file is retried by the subsequent orphan scan in the same recovery pass. If deletion continues to fail, recovery may still complete the database reconciliation and remove the journal while leaving that UUID-scoped temporary file behind; a later no-journal recovery retries cleanup. The no-journal cleanup scan likewise preserves a file whose unlink fails and can retry it on a later call. Only exact target-bound filename patterns containing an RFC 4122 version-4 UUID are eligible; malformed UUIDs, other UUID versions or variants, lookalike names, and unrelated files are preserved. The cleanup directory sync is not best-effort: if at least one temporary entry was removed and syncing its directory fails, recovery reports the sync error even though the database reconciliation and journal-removal commit may already have completed. In that post-commit case the installed or restored target and retained rollback database remain authoritative; a later recovery sees no journal, retries any remaining recognized cleanup, and returns `nothing-to-recover` once cleanup succeeds. Cleanup never targets the retained rollback database.


### Backup staging publication correlation

For regular staging files, the Recovery Manager inventory compares device/inode identity with the corresponding published database or manifest path. `same-file` identifies the hard-link publication boundary where the final name exists but removal of the temporary name has not completed; `absent` means no corresponding final entry was observed, and `different-file` means both names exist but do not identify the same file. `non-regular` and `unavailable` are conservative observations. This comparison is point-in-time metadata, not a lifecycle-state guarantee: a crash, concurrent non-cooperating writer, or later namespace change can invalidate it. It is diagnostic only and never authorizes cleanup or recovery.


Backup staging-file inventory reports `sizeBytes` only when the filesystem's bigint size is within JavaScript's safe-integer range. Larger files are reported with `sizeBytes: null`; the inspection does not round an exact byte count into an imprecise number.

### SQLite connection and journal-sidecar preconditions for restore and recovery

Before calling restore, rollback, or recovery, the caller must close every SQLite connection to the target in every process and prevent new connections until the operation has completed. Shakeflake checks for the target's `-journal`, `-wal`, and `-shm` paths and refuses to proceed when any exists. Restore and rollback fail before creating a restore journal; recovery returns `manual-intervention` without changing the interrupted restore artifacts until the sidecar is resolved. This is a fail-closed safeguard against journal or sidecar state that may not be represented in the main database file.

The sidecar check is only a point-in-time, defense-in-depth check. The absence of those paths does **not** prove that no process still has the database open: a connection can exist without WAL/SHM files, and another process can open the database or create sidecars immediately after the check. Shakeflake cannot enumerate or revoke connections owned by other processes. An open connection may remain attached to the old database object after a path rename on some platforms, while other platforms may reject the rename because of open handles. Either outcome can leave callers with inconsistent views or a failed operation. Do not delete journal, WAL, or SHM files manually to bypass the check; close connections and let SQLite resolve its journal state before retrying. Keep the target quiescent for the full operation.
