# Shakeflake data model (initial)

## Principles

- Preserve exact input independently of interpretation.
- Store Unicode code points as scalar values, not UTF-16 code units.
- Distinguish Unicode character names from phonetic labels.
- Distinguish IPA membership, extIPA membership, and Unicode availability.
- Attach provenance to every interpreted inventory entry.
- Represent unknown notation without data loss.

## Inventory entry

An entry has a stable project identifier, exact Unicode sequence, system membership, broad kind, optional source-backed label, code points, and provenance. Parser lexical atoms additionally expose `baseCodePoint`, the scalar value of their single non-combining base. This is Unicode identity metadata only; it does not classify spacing modifier letters or assign phonetic behavior. The current inventory is a small implementation seed, not a complete IPA/extIPA database.

## Source spans and diagnostics

Parser token and syntax-node spans are half-open UTF-16 code-unit offsets into the original JavaScript string. When an outer delimiter pair is recognized, the body spans retain offsets into the full source, including the delimiter prefix. These offsets are intended for JavaScript slicing and editor integration; they are not Unicode code-point indexes or grapheme indexes. Parser diagnostics carry the same source-span convention. Current diagnostics include orphan combining marks, dangling tie bars, and unmatched outer delimiters. A combining mark without a preceding lexical atom is preserved as an `orphan-combining-mark` token rather than being silently promoted to a base symbol.

## Normalization

Parsing MUST NOT normalize input implicitly. NFC/NFD/NFKC/NFKD are explicit transformations producing new strings. The original source remains available for lossless serialization.

## Interpretation boundary

A Unicode combining mark is not automatically an IPA diacritic. Unicode properties support text processing; phonetic meaning must come from an authoritative phonetic source and an explicitly reviewed mapping.

## Inventory indexes

`createInventoryDatabase()` builds exact-sequence, code-point, stable-ID, and system indexes over explicitly curated entries. `resolveSequence()` performs a case-sensitive, normalization-free literal lookup and reports `unmatched`, `resolved`, or `ambiguous`; optional system filtering narrows candidates without changing their underlying membership. A multi-code-point sequence is resolved only when that exact sequence is explicitly present in the inventory. The analyzer may scan contiguous parser-token spans and returns every exact match, including overlaps; it does not normalize, cross source gaps, mutate tokens, or choose a longest match. The detailed analyzer can attach each candidate's inventory provenance and separately curated phonetic annotations. Missing annotation database (`unavailable`) is distinct from an available database with no record (`not-recorded`), and neither state changes inventory resolution. Ambiguous candidates remain separate and are never ranked or selected by their annotations. The enriched analyzer can additionally attach literal UnicodeData records when the inventory database was constructed with a Unicode database, and separately curated diacritic interpretations for entries explicitly classified as diacritics. Unicode metadata includes dataset version, source URL, optional SHA-256, and per-code-point resolution distinguishing an individual UnicodeData record, compressed First/Last range membership, and missing data. Range membership never fabricates an individual character record. Aggregate states distinguish unavailable database, no record or range data, range-only coverage, partial coverage, and complete individual-record coverage. Diacritic interpretation states distinguish unavailable, not recorded, and recorded; non-diacritic entries are marked not applicable. UnicodeData ranges are not expanded into synthetic character records by this join. Unicode joins remain literal metadata joins and never imply IPA membership or phonetic meaning.

## Phonetic annotations

Phonetic descriptions are separate, provenance-bearing annotations linked to inventory entry IDs. Partial descriptions do not imply guessed defaults. Multiple annotations can represent competing analyses.

## Diacritic interpretations and applications

A diacritic interpretation links an explicitly classified diacritic inventory entry to a source-backed description, target scope, and broad operation. Unicode combining-mark status never creates phonetic meaning.

A diacritic attachment records a selected interpretation on a parser lexical-atom index and preserves the input/source order of attachments. This index is not a phonological segment index. It does not mutate the segment's phonetic features. The application database validates segment bounds, inventory links, interpretation links, and unique order positions.

Composition constraints are explicit, provenance-bearing relationships between interpretation definitions: `may-co-occur`, `incompatible`, or `left-before-right`. The first two relations are symmetric during lookup; `left-before-right` is directional and is returned only in its declared order. They are stored as claims only. The database does not enforce, infer, or execute them; consumers must treat missing constraints as unknown, not as permission or prohibition.

The parser preserves unattached combining marks as separate orphan tokens with source spans and warnings. The parser's lexical-atom index must not be interpreted as a phonological segment index.

No authoritative diacritic interpretation or composition data is populated yet. Automatic application, feature mutation, normalization, and IPA/extIPA conformance remain unimplemented.


## Provenance evidence in enriched analysis

When a source registry is supplied to enriched analysis, each candidate receives a provenance evidence list with separate records for inventory entries, phonetic annotations, and diacritic interpretations. Each item retains its original provenance claim, resolved source metadata, and unresolved source IDs. The aggregate resolution state is `unavailable` when no registry was supplied, `complete` when every referenced source ID resolves, and `incomplete` when at least one ID is missing. This is a registry-resolution report, not an independent verification of the underlying claim. Unicode dataset provenance remains separately available as dataset version, source URL, and optional digest; it is not merged into phonetic evidence.


## Database dependency identity

Phonetic-annotation and diacritic-interpretation databases expose the exact inventory database instance used when their links were validated, together with an immutable snapshot of the source registry used at construction. `createAnalysisContext` rejects annotation databases bound to a different inventory instance and rejects conflicting metadata for source IDs present in both registries when an explicit context registry is supplied. This is an instance-level dependency check; it does not establish semantic equivalence between independently constructed inventory databases.

## Versioned dataset identities and analysis manifest

Inventory, Unicode, phonetic-annotation, and diacritic-interpretation database constructors accept an optional caller-assigned dataset identity (`id`, `version`, and `schemaVersion`). The database exposes an immutable copy; missing identity remains `null`. These values identify a dataset revision by declaration only: they are not content hashes, proof of source correctness, or a guarantee that two independently built datasets contain identical records. Unicode databases additionally retain their Unicode release, source URL, optional SHA-256, and record/range counts.

## Content fingerprints

Each dataset database exposes an asynchronous `fingerprint()` method. It computes SHA-256 over a canonical JSON representation of the database's semantic records (inventory entries, Unicode records and compressed ranges, phonetic annotations, or diacritic interpretations). Object keys are recursively sorted; record collections are sorted by their stable identifiers or code points; array order inside a record remains significant. Dataset identity, source-registry metadata, and database configuration are excluded from content fingerprints. The fingerprint therefore identifies the canonicalized semantic record set, not the original source file bytes. Unicode's optional source-file SHA-256 remains a separate value. The implementation requires Web Crypto SHA-256 and fails explicitly when unavailable; it never silently substitutes a weaker digest.
