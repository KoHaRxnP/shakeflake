# Shakeflake

A structured phonetic transcription processing toolkit for IPA and extIPA.

Shakeflake is being built as a Unicode-aware foundation for representing, parsing, inspecting, and validating phonetic transcriptions. Its central design principle is to preserve source text exactly while keeping Unicode facts, phonetic interpretation, and validation policy separate.

## Workspace

- `packages/data` — versioned inventories and source provenance.
- `packages/core` — shared data model and Unicode utilities.
- `packages/parser` — loss-preserving transcription parser.
- `packages/analyzer` — feature analysis over explicitly known data.
- `packages/audit-store` — transactional SQLite persistence, crash-resumable append journaling, external-head CAS, HTTP service adapters, and verified online backups.
- `packages/validator` — structural and inventory-aware diagnostics.
- `specification/` — language-independent project specifications.
- `tests/` — conformance and Unicode regression suites.

## Status

Early development. The initial parser is deliberately conservative: it preserves unknown symbols rather than guessing their phonetic meaning. The initial inventory is not yet a claim of complete IPA/extIPA coverage.

Node.js `>=22.16.0` is required. The audit-store online backup helper uses the native `node:sqlite` backup API.

## Development

```sh
pnpm install
pnpm test
pnpm typecheck
```

## Design commitments

1. Unicode identity is not the same thing as phonetic identity.
2. Normalization is explicit; parsing never silently rewrites source text.
3. Unknown or nonstandard notation is preserved and reported, not discarded.
4. Every interpreted inventory entry must carry provenance.
5. IPA and extIPA share a representation model without conflating their status.

## License

License has not yet been selected.

### SQLite restore recovery guarantees

The audit-store restore journal is the authority for reconciling interrupted restores. Recovery validates the installed backup or retained rollback candidate before changing database paths, and leaves the journal and remaining candidates available when a required operation fails. If recovery cannot unlink the final journal, the journal remains authoritative and a later recovery can retry. If journal unlink succeeds but the following directory sync fails, the logical commit has already occurred: the target and retained rollback remain in place, the call reports the durability error, and a later recovery sees no pending journal. A thrown error after journal removal therefore does not imply that the target was left unchanged. These application-level failure tests do not establish power-loss durability; filesystem and hardware guarantees remain deployment-specific.

Recovery failure testing also covers consecutive faults while preserving an unexpected target occupant: a directory-sync failure after moving the occupant to a conflict path, followed by a rollback-install rename failure on the next attempt. Both failures leave the journal, staged candidate, rollback candidate, and conflict bytes available; a subsequent retry installs the validated original database, preserves the conflict file byte-for-byte, and converges to an idempotent no-op. This is application-level injected-I/O coverage, not a power-loss durability guarantee.


A separate recovery test injects an `EIO` while moving an unexpected target occupant to its conflict path. The first attempt leaves the unexpected target, journal, staged replacement, and rollback candidate intact; after the failure is removed, retry restores the original database and preserves the unexpected target bytes in the conflict file. This covers failure of the preservation rename itself, distinct from failures after that rename succeeds.


Restore-journal validation also requires the staged and rollback paths to share a canonical RFC 4122 version-4 UUID token. A journal with a syntactically UUID-shaped but invalid-version/variant token is rejected before recovery mutates the target, staged file, rollback candidate, or journal.


Restore journals are read through a single file handle and are limited to 64 KiB. Recovery and read-only inspection both reject oversized or non-regular journal files before parsing; recovery leaves the journal and all referenced database artifacts untouched for manual intervention. The size ceiling also bounds JSON parsing and allocation for malformed or externally modified sidecars.


### SQLite backup staging inventory

The read-only Recovery Manager snapshot includes recognized database and manifest staging files left by interrupted backup creation. Each entry reports its kind, whether it is a regular file, and its size when available. Inspection does not open file contents, remove files, or attempt to resume backup creation. The inventory is scoped to the configured filename prefix and is collected while holding the cooperative rotation lock; it is not an atomic snapshot against processes that ignore that lock. Treat reported staging files as evidence for operator review, not as automatically safe cleanup candidates.


Staging inventory entries also expose the generation ID encoded in their filename, so database and manifest temporary artifacts can be correlated with each other and with the generation inventory. This is an identifier-only correlation: it does not infer the backup operation's exact interruption point or authorize cleanup.

The inventory uses non-following metadata inspection: a matching symlink is reported as a non-regular entry, and its referent is not read or changed.

Process-interruption tests use child processes and forced termination to exercise four backup publication windows: an interrupted native SQLite backup that leaves a database staging file, a database published before its manifest exists, a manifest staging file left after database publication, and a manifest published while its staging hard link still exists. The tests then inspect the resulting filesystem state through `SqliteRecoveryManager`; they do not claim to exercise every filesystem or power-loss failure mode.

### SQLite backup publication errors

A failed backup call does not always mean that no generation was published. If directory sync fails after the database file is published but before its manifest is published, the database remains as an unmanifested candidate and is reported as invalid by recovery inspection. If directory sync fails after both the database and manifest are published, the call still rejects, but the generation may already be verifiable. Callers handling backup errors should inspect the destination generation before retrying or reporting that no backup exists; retries must not assume the original destination is absent. Injected-I/O tests cover both publication boundaries. These tests describe application-visible filesystem state and do not establish power-loss durability. Separate injected failures during the database-file sync and manifest-file sync cover the earlier publication stages: a database sync failure leaves no published generation, while a manifest sync failure leaves the already-published database as an unmanifested candidate. In both cases, ordinary exception cleanup removes remaining staging paths; cleanup itself remains best-effort if the filesystem also fails during unlink.

### SQLite backup retention and restore artifacts

Generation retention only considers regular candidates whose names match the configured generation prefix, timestamp, UUID, and `.sqlite` suffix, and it removes a candidate only after its database and manifest have both passed verification. Target-specific rollback databases use a different `<target>.rollback-<uuid>.sqlite` name; restore journals, restore staging files, rollback-manifest staging files, and rotation/operation lock directories are not generation candidates. However, a generation file can itself be used as a restore target. Before pruning any verified candidate, retention therefore acquires that exact target's cooperative operation lock and checks for a pending `.restore-journal.json`; a journal causes retention to preserve the database and manifest and report a failure until explicit recovery completes. Rollback files remain outside the generation filename pattern. An integration test restores a database, prunes older generations in the same directory, and then successfully uses the retained rollback database.

### SQLite generation retention and target-operation coordination

Before deleting a verified generation, retention acquires the same target-specific `.shakeflake-operation.lock` used by restore and rollback for that exact database path. It then repeats the database and manifest identity checks while holding the lock and keeps the lock through both unlinks. If a restore/rollback already owns the target lock, retention fails closed and preserves the generation; if retention owns it first, a concurrent target operation fails fast rather than racing deletion. The lock order is rotation lock followed by one target-operation lock; restore and rollback acquire only the target-operation lock and never request the rotation lock, so this coordination introduces no reverse-order wait cycle. This is cooperative locking and does not protect against processes that ignore Shakeflake locks or hostile filesystem namespace races.


### SQLite online backup progress and concurrency

`backupSqliteDatabase(source, destinationPath, manifestPath?, options?)` accepts an optional fourth argument. `options.rate` controls the number of pages passed to each native SQLite backup step (a positive safe integer; the Node.js default is 100). It is a batch size, not a time-based throttle. `options.onProgress` receives a frozen `{ remainingPages, totalPages }` snapshot after native backup steps. The observer runs synchronously, so it should return promptly and should not throw; if it does throw, the backup rejects and ordinary staging cleanup is attempted.

The source `DatabaseSync` connection must remain open until the returned promise settles. Callers must also coordinate application writes when they require a fixed application-level snapshot. Writes made through the same source connection may be reflected in the backup as it proceeds. Writes made through other connections cause the native SQLite backup operation to restart; the helper does not impose a retry count or completion deadline. Under sustained external writes, completion time is therefore not bounded by this API.

Publication is no-replace: an existing database destination or manifest is never overwritten. If the database destination already exists, the call rejects before publishing a new generation. If the database is published successfully but the manifest destination already exists, the call rejects and leaves the newly published database as an unmanifested candidate while preserving the pre-existing manifest. In either case, inspect both paths before retrying; do not remove or replace an existing entry automatically. Tests cover both collision boundaries and confirm that ordinary staging files are cleaned up.\n\nThe Node.js backup API does not expose an abort signal, cancellation handle, or timeout option. Racing the promise against a timer does not cancel the native backup. Do not delete or reuse its staging path merely because an external timeout has elapsed; the underlying operation may still be active. If a hard deadline is required, isolate the backup in a process whose termination and leftover-staging recovery are managed explicitly. Progress callbacks are observational and do not provide cancellation or a guarantee of completion.
