# Coverage and verification status

This document is the source of truth for what Shakeflake currently claims to support.

| Area | Current state | Notes |
|---|---|---|
| Unicode scalar iteration | Implemented | Uses JavaScript code-point iteration. |
| UnicodeData parsing | Initial implementation | Parses the 15 UCD fields and preserves First/Last ranges; exact code-point resolution distinguishes individual records, compressed range membership, and missing data. Dataset version/source/hash metadata is exposed; no phonetic meaning is inferred. |
| Explicit Unicode normalization | Implemented | Caller selects NFC/NFD/NFKC/NFKD. |
| Grapheme segmentation | Implemented with runtime support | Uses Intl.Segmenter; fallback is intentionally conservative. |
| Loss-preserving source retention | Initial implementation | Serializer returns the original source. |
| Structural tokenization | Initial implementation | One `lexical-atom` token per non-combining base scalar, including spacing modifier letters; `baseCodePoint` exposes scalar identity only. Following combining marks stay attached; leading/unattached marks are preserved as orphan tokens with warnings. No modifier attachment or multi-scalar symbol interpretation is inferred. Tie-bar, length-mark, tone-symbol, and stress-mark tokens are lexical only. |
| Structural relations and groups | Initial implementation | Adjacent tie-bar relations and contiguous tone-symbol runs; no phonological interpretation. |
| Parser diagnostics | Initial implementation | Source-located warnings for orphan combining marks, dangling tie bars, and unmatched outer delimiters; not a complete grammar validator. |
| Syntax tree | Initial implementation | Groups tie-bar chains and tone-symbol runs; tokens and nodes retain half-open UTF-16 source spans and raw source. |
| AST validation | Initial implementation | Checks exact token coverage, group shape, member references, and source-span consistency. |
| IPA inventory | Seed only; indexed | Not complete; current entries are explicitly unverified. |
| IPA diacritics | Semantic schema initial implementation | Source-backed interpretation records; no authoritative data populated. Enriched analysis attaches only explicit records to inventory entries classified as diacritics. |
| extIPA inventory | Not implemented | Requires authoritative extIPA source review. |
| Inventory indexing | Initial implementation | Exact-sequence, code-point, ID, and system indexes; explicit literal-sequence resolution reports unmatched/resolved/ambiguous candidates with optional system filtering. Analyzer scans contiguous token spans and returns all exact matches, including overlaps; it does not mutate tokens or choose a longest match. Detailed resolution attaches per-candidate inventory provenance and optional phonetic annotations without resolving ambiguity. Enriched resolution can attach literal UnicodeData records, compressed-range membership (without fabricating records), dataset provenance metadata, explicitly curated diacritic interpretations, and optional source-registry-resolved provenance evidence. Evidence categories remain separate; missing source IDs are reported rather than discarded. |
| Phonetic annotation schema | Initial implementation | Partial descriptions with provenance; no authoritative annotations populated. Detailed analyzer distinguishes annotation database unavailable from no annotation recorded. |
| Diacritic application model | Initial implementation | Explicit lexical-atom-indexed attachments, reference validation, and source-order retention; no feature mutation. |
| Diacritic composition metadata | Initial implementation | Explicit pairwise constraints with provenance; constraints are not automatically enforced. |
| Phonetic feature analysis | Not implemented | No feature inference is performed. |
| Diacritic application engine | Not implemented | No automatic phonetic effects or feature changes. |
| Full IPA/extIPA grammar | Not implemented | Parser remains a conservative structural prototype. |
| Conformance suite | Initial tests | Must be expanded using authoritative examples and edge cases. |

Do not describe Shakeflake as fully IPA/extIPA compliant until each row has explicit evidence and passing conformance coverage.


| Provenance evidence resolution | Initial implementation | Enriched candidates can resolve source IDs for inventory, phonetic annotation, and diacritic interpretation records against an optional registry. Unresolved IDs are retained; this does not independently verify source claims. |


| Reusable analysis context | Initial implementation | A context facade reuses constructed inventory/annotation databases and exposes basic, detailed, and enriched resolution methods with explicit per-call system-filter overrides. It does not independently validate or rebuild supplied databases. |


| Analysis dependency consistency | Initial implementation | Phonetic and diacritic databases expose their bound inventory instance and captured source registry. Analysis-context construction rejects mismatched inventory instances and conflicting/missing source metadata when a context registry is supplied. Semantic equivalence across separately constructed databases is not inferred. |

| Dataset identity and analysis manifest | Initial implementation | Optional caller-declared IDs/versions/schema versions are exposed by immutable database metadata. Analysis contexts expose a frozen manifest with record counts, Unicode source metadata, filters, and source IDs. Identity coverage is explicitly partial when any included database lacks a declared identity; identities are not content hashes. |
| Canonical content fingerprint | Initial implementation | Database fingerprints use SHA-256 over canonicalized semantic records; inventory, Unicode, phonetic, and diacritic datasets are supported. Analysis contexts asynchronously generate fingerprint-bearing manifests. This does not verify provenance claims or reproduce original source files. |


| Reproducible analysis input record | Initial implementation | Captures exact source text, notation, caller-declared parser version/options, input SHA-256, and fingerprint-bearing dataset manifest. Parser options and version must be supplied by the caller; analysis outputs and runtime environment are not yet captured. |


| Independent verification report | Initial implementation | Stores a separate immutable report with verifier version/time, analysis reproduction status, cryptographic signature status, caller-supplied key trust state, overall status, and explicit limitations. It does not modify the artifact or independently establish source truth. |\n| Versioned analysis artifact | Initial implementation | Combines reproducibility inputs with enriched inventory matches, parser diagnostics, and token count. Preserves ambiguous candidates. Canonical JSON serialization and deserialization validate envelope version, dataset identity/manifest structure, inventory candidate and provenance shapes, payload SHA-256 integrity, and the independently recomputed input digest. Restored snapshots are recursively frozen. `verifyAnalysisArtifact` reparses the recorded source and recomputes enriched matches against a supplied context, comparing dataset fingerprints and parser version. It also requires matching declared analyzer/core/data package versions for a `reproduced` result; legacy artifacts without this identity and unsupported parser options are `incompatible`. Package versions are caller-declared metadata, not binary attestations. Full runtime/build replay is not implemented. Optional detached ECDSA P-256/SHA-256 signatures cover the exact canonical serialized artifact; callers supply keys and key IDs. Signature validity does not establish key trust, source truth, or provenance correctness. |


| Source snapshot integrity evidence | Initial implementation | Computes SHA-256 over acquired raw bytes and records byte length, retrieval metadata, optional independently supplied expected digest, and matched/mismatched/not-checked status. A source URL or registered identity alone never establishes integrity. |
| Record-to-source content review | Schema and factory implemented | Explicitly records supported, contradicted, inconclusive, or not-reviewed assessments with reviewer, method, timestamp, and locator. No record is marked supported without an explicit review. |

| Inventory source evidence integration | Initial implementation | Inventory databases can attach immutable source snapshots and record-to-source reviews, validate source and record references, enforce digest/status consistency, and query evidence by source or inventory record. Evidence is currently held in memory; durable persistence and inclusion in analysis artifacts/manifests remain future work. |

| Artifact source evidence | Initial implementation | Enriched inventory candidates in analysis artifacts now carry the acquisition snapshots for their cited sources and explicit content reviews for the matched inventory record. Canonical artifact serialization and deserialization validate and preserve these evidence records. This remains evidence capture, not an independent re-review of source truth. |

| Source evidence verification report | Initial implementation | Verification reports separately summarize raw snapshot digest states, record-to-source review states, and evidence completeness. Contradicted reviews or mismatched snapshots fail the overall report; missing or unchecked evidence prevents full verification. Artifact envelope integrity remains explicitly not-checked by report creation and must be validated through artifact deserialization. No live source fetch or independent re-review is implied. |

| Verification report persistence | Initial implementation | Versioned canonical JSON envelope with SHA-256 semantic integrity, strict structural and consistency checks, round-trip restoration, and recursively frozen snapshots. Integrity detects modification but is not an authenticity signature. |

| Detached verification report signature | Initial implementation | Optional ECDSA P-256/SHA-256 signatures cover the exact canonical serialized report bytes. Verification checks the signature before parsing the report, then validates the report envelope and integrity. Key storage and trust/revocation policy remain caller-managed; signature validity does not establish source truth. |

| Verification key registry and trust policy | Initial implementation | Immutable in-memory registry for caller-owned ECDSA P-256 public keys, unique key IDs, trust states, validity windows, and revocation metadata. Registry-backed signed-report verification distinguishes unknown, untrusted, revoked, expired, and cryptographically invalid keys. Revocation can fail closed against current state or use explicitly supplied pre-revocation trust for historical evaluation. The signed-report format has no trusted signing timestamp, so validity is evaluated at relying-party evaluation time; this is not proof of when a signature was created. No certificate-chain, transparency-log, or authenticated revocation-feed support. |

| Verification key registry persistence | Initial implementation | Canonical JSON snapshot stores public ECDSA P-256 keys as SPKI plus trust/validity/revocation metadata, with SHA-256 integrity validation and strict envelope/record shape checks. Deserialization imports verify-only public keys; private keys are never serialized. Persistence requires exportable public keys and integrity is not authenticity or authorization. |
| Verification key rotation | Initial implementation | Produces a new immutable registry snapshot, marks the prior key revoked at an explicit rotation time, preserves its prior trust state for policy evaluation, and adds a caller-supplied replacement key. This is an in-memory transformation; durable storage, audit-log append guarantees, and atomic multi-process updates remain the application's responsibility. |

| Verification key registry persistence | Initial implementation | Canonical JSON snapshot stores public ECDSA P-256 keys as SPKI, trust/validity/revocation metadata, and key lifecycle events, with SHA-256 integrity validation and strict envelope/record/event shape checks. Deserialization imports verify-only public keys. Private keys are never serialized. Persistence requires exportable public keys; the digest detects accidental modification but is not authenticity or authorization. |
| Verification key rotation and history | Initial implementation | Rotation creates a new immutable registry snapshot, marks the prior key revoked at an explicit time, records the replacement relationship and reason in registry history, and adds a caller-supplied replacement key. History survives serialization round trips. This is tamper-evident only against accidental changes, not an externally anchored append-only audit log; durable storage, atomic multi-process updates, and trusted audit anchoring remain the application's responsibility. |

| Verification key purpose restrictions | Initial implementation | Every registry key declares a non-empty, unique purpose set (analysis-artifact-signing and/or verification-report-signing). Registry-backed report verification rejects keys without report-signing purpose; persistence preserves purpose metadata and rotation requires an exact purpose-set match to prevent privilege escalation or accidental scope changes. Purpose metadata is registry policy, not a certificate or external authorization claim. |

| Verification key lifecycle history validation | Initial implementation | A semantic verifier checks event chronology, event shape relationships, key references, replacement references, and consistency between revocation events and the current key snapshot. This detects malformed or internally inconsistent histories; it does not prove authorship, prevent an attacker from rewriting both history and registry state, or provide an externally anchored append-only audit log. |

| Individual key revocation | Initial implementation | Creates a new immutable registry snapshot, preserves key material and purpose scope, records prior trust and revocation reason, and appends a lifecycle event. Duplicate revocation and rotation of an already-revoked key are rejected; lifecycle timestamps cannot move backward. History validation checks replacement purpose compatibility and replacement validity start. This remains caller-managed registry state, not an externally anchored audit log. |

| Signed registry checkpoints | Initial implementation | Creates detached ECDSA P-256/SHA-256 signatures over the exact serialized registry digest, lifecycle-event count, creation time, signer key ID, and previous-checkpoint digest. Verification checks signature, current registry digest/count, and optional expected predecessor. Checkpoints only act as external anchors when stored and retrieved independently of the registry; key trust, timestamp authority, durable append-only storage, and checkpoint distribution remain application responsibilities. |

| Registry checkpoint persistence | Initial implementation | Signed registry checkpoints now have deterministic JSON serialization and strict deserialization with exact-field, format/version, digest, timestamp, count, predecessor, and signature-encoding validation. Restored checkpoints are immutable; cryptographic signature and registry-state verification remain separate explicit steps. |

| Registry checkpoint chain verification | Initial implementation | Verifies each checkpoint signature, predecessor links, chronological order, duplicate checkpoint digests, optional expected signer and independently pinned head, and the final checkpoint against the current registry. Earlier registry snapshots are not available for historical digest comparison; without an independently pinned head, truncation/rollback cannot be ruled out. |


| Registry checkpoint authority trust | Initial implementation | A separate caller-supplied authority registry can resolve each checkpoint signer ID, enforce the dedicated registry-checkpoint-signing purpose, evaluate trust/validity/revocation policy, and support signer rotation across a chain. The authority registry must be maintained in a distinct trust domain from the subject registry. The caller remains responsible for selecting the correct authority registry, independently pinning the chain head, and managing durable trust state. |


| Historical checkpoint signer evaluation | Initial implementation | Authority-chain verification can optionally evaluate each signer's trust and validity at the checkpoint's signed `createdAt` value, allowing a properly rotated, formerly trusted signer to authenticate an earlier checkpoint. This is not trusted timestamping: `createdAt` is a signer-controlled claim. Current-state evaluation remains the default and fails closed for revoked keys. |


| Historical registry snapshot audit | Initial implementation | An optional snapshot-aware verifier checks every checkpoint against its corresponding historical registry snapshot, validates checkpoint linkage and signatures, requires lifecycle history to remain an append-only prefix across snapshots, and validates each snapshot's lifecycle history semantics. This detects omitted/re-written lifecycle events among supplied snapshots but cannot prove that snapshots were not omitted before the supplied chain or that the snapshots were independently retained. External head pinning and trusted storage remain necessary. |


| Registry audit log persistence and append | Initial implementation | Adds immutable ordered audit-log entries pairing each signed checkpoint with its exact serialized registry snapshot. Genesis creation and append validate checkpoint signatures, predecessor linkage, snapshot digests, and append-only lifecycle history; canonical JSON persistence carries a SHA-256 integrity digest and restores immutable snapshots. Verification supports an independently pinned head. This is an application-level data structure, not transactional storage: callers must provide atomic durable writes, access controls, independent backup/head retention, and authority-key rotation handling. |


| Multi-authority registry audit logs | Initial implementation | Adds authority-registry-backed audit-log creation, append, and verification. Different checkpoints may be signed by different keys with the dedicated checkpoint-signing purpose; each signer is checked against the caller-maintained authority registry and trust policy. Optional checkpoint-time trust evaluation supports historical verification across key rotation, but uses signer-asserted checkpoint timestamps rather than trusted timestamping. The original single-key API remains available. |


| Audit-log compare-and-swap append | Initial implementation | Adds a strict multi-authority append API requiring the independently observed checkpoint head digest and entry count. It rejects stale snapshots and checkpoints that do not extend the expected head, and detects duplicate checkpoint digests during verification. This is an optimistic concurrency guard only: callers must still atomically compare-and-swap the durable stored log; the library cannot prevent races between separate processes or detect rollback without an independently retained head. |


| Independently signed audit-head receipts | Initial implementation | Adds signed, sequenced head receipts bound to a stable caller-supplied log ID, entry count, checkpoint digest, signer key, and predecessor receipt digest. Receipt-chain verification checks signatures, authority purpose/trust, sequence continuity, chronology, and an optional independently pinned receipt digest; a log-binding verifier confirms the latest receipt describes the supplied audit log. Receipts detect rollback only when the latest receipt digest is retained outside the log in an independent trust domain. Atomic compare-and-swap of the external receipt pointer remains the storage adapter's responsibility. |


| Transactional SQLite audit storage | Initial implementation | Adds a Node.js 22.16.0+ SQLite adapter with `BEGIN IMMEDIATE`, transactional compare-and-swap over revision/entry count/receipt head, atomic writes of the serialized audit log, receipt chain, and a separate local head row, stale-writer conflicts, rollback behavior, reopen persistence, and fail-closed detection of local row divergence. The local head row is not an independent rollback-resistant anchor; applications must pin the receipt digest in a separately controlled trust domain and verify all serialized Shakeflake values on recovery. |


| Independent audit-head recovery gate | Initial implementation | Adds a read-only external-anchor contract and a fail-closed recovery function comparing independently retained log ID, entry count, checkpoint head, and receipt head against SQLite state. Missing or mismatched anchors reject recovery. Cryptographic log/receipt verification remains a separate required step; atomic coordination with a remote anchor is provider-specific and is not claimed. |


| Crash-resumable external audit append protocol | Initial implementation | Defines durable staging-journal and external CAS contracts plus orchestration and restart recovery. Recovery retries remote CAS only when the external head still equals the predecessor, finalizes when it already equals the candidate, and rejects divergent state. A concrete durable journal backend and provider-specific CAS implementation remain unimplemented. |


| Durable SQLite external append journal | Initial implementation | Adds a SQLite-backed staging journal sharing the audit store connection. It atomically enforces one pending append per log, checks the active local predecessor, persists the full candidate with a SHA-256 corruption check, supports idempotent staging/finalization, and atomically commits the log/local head while recording completed operation IDs. Restart recovery is tested against a file-backed SQLite database. The external provider still must supply atomic CAS; local journaling does not create a distributed transaction or authenticate candidate signatures. |


| SQLite external head CAS adapter | Initial implementation | Adds a second-database SQLite adapter with transactional `BEGIN IMMEDIATE` compare-and-swap, strict head transition validation, stale-predecessor rejection, concurrent-writer coverage, persistence across reopen, and end-to-end coordination with the local SQLite journal. This provides atomic CAS but is not independently rollback-resistant against an administrator who can replace the anchor database; production deployments need a separately controlled trust domain. |

| External head CAS provider contract | Initial implementation | Defines atomic durable-CAS semantics, stale-predecessor behavior, strict one-step head transitions, cross-log rejection, and provider guarantee documentation. A reusable Vitest conformance suite is applied to both SQLite and HTTP client adapters. A SQLite-backed Fetch service and Node.js HTTP adapter are implemented; deployment and identity-provider guarantees remain host responsibilities. |

| HTTP external head CAS client | Initial implementation | Adds an HTTPS-only (loopback HTTP permitted) fetch-based adapter with Bearer-token callback, request timeout, strict response validation, deterministic idempotency key, 409 conflict mapping, and no automatic retry after ambiguous write failures. The remote service's atomicity, durable acknowledgement, idempotency storage, authentication enforcement, and rollback resistance remain deployment responsibilities. |


| Durable HTTP external head service | Initial implementation | Adds a Fetch Request/Response handler backed by SQLite. Head CAS outcomes and idempotency records are committed in the same `BEGIN IMMEDIATE` transaction; results are scoped by authenticated principal and log ID, authorization runs before idempotency lookup, same-key/different-body reuse is rejected, and stale conflicts are replayable. Includes strict path/payload/head validation, body-size limits, and explicit 401/403/404/405/409/413/503 outcomes. The service is a handler, not a network listener or deployment: the host must provide TLS, authentication/authorization, database lifecycle/backup, rate limiting, and operational controls. The SQLite database is atomic but not rollback-resistant against an administrator who can replace it.\n

| Node.js HTTP server adapter | Initial implementation | Adds `createNodeHttpAuditHeadServer`, which bridges Node's `node:http` server to the Fetch-compatible service handler, including request-stream conversion, hop-by-hop header filtering, response propagation, and non-disclosing 500 responses. The returned server is not started automatically; the host owns listening, TLS termination, graceful shutdown, connection limits, and deployment. |
| Bearer authentication integration | Initial implementation | Adds `createBearerAuditHeadAuthorizer` to connect a host-provided token verifier and per-log authorization policy to the service. It does not issue tokens or implement JWT verification. Authentication-provider failures propagate to the service as 503; invalid/missing credentials return 401 and denied permissions return 403. |


| Independent-connection HTTP CAS coordination | Initial implementation | Configures a bounded SQLite busy_timeout per connection and verifies competing writers using two independent connections to one file-backed database. The write transaction uses BEGIN IMMEDIATE; one predecessor can be advanced only once, and lock contention that exceeds the configured wait is returned as a retryable 503 with Retry-After. Stored head rows are revalidated before being returned. This is SQLite connection-level coordination, not a proof of distributed availability or rollback resistance. |

| Abrupt writer-process termination recovery | Initial implementation | A child Node.js process begins a SQLite write transaction and inserts an uncommitted audit head, then is forcibly terminated. Reopening through the service verifies that the uncommitted head and idempotency result are not visible. This tests SQLite transaction recovery under the CI runtime and local filesystem, not power-loss durability or rollback resistance. |
| Authenticated principal identifier validation | Initial implementation | Rejects empty, oversized, or ASCII-control-containing principal IDs before idempotency scoping. Authentication is invoked per request through the host callback; token issuance, cryptographic verification, and key rotation remain host responsibilities. |

| Idempotency retention maintenance | Initial implementation | Adds an explicit transactional pruning API with caller-supplied cutoff and bounded deterministic batches. No automatic expiry is enabled. Operators must retain outcomes for at least the documented client retry/recovery horizon; an unsafe cutoff can remove replay outcomes. |


| SQLite HTTP service health | Initial implementation | `healthCheck()` runs `PRAGMA quick_check(1)` and checks the required tables/index; it reports bounded status values and does not expose database error details. |
| SQLite HTTP service statistics | Initial implementation | `getStatistics(logId?)` reports audit-head and idempotency counts plus oldest/newest idempotency timestamps, without exposing principal IDs or keys. |

| SQLite online backup | Initial implementation | `backupSqliteDatabase()` uses Node.js `node:sqlite` online backup, then opens the destination read-only and requires `PRAGMA quick_check(1)` to pass. A restore test reopens the backup through the HTTP audit service and verifies both head data and idempotent replay. Backup encryption, off-site transfer, retention, access control, and restore orchestration remain deployment responsibilities. |
