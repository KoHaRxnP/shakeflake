# Processing pipeline

The intended pipeline is:

```text
Source text
   |
   v
Unicode-aware tokenization
   |
   v
Loss-preserving syntax tree
   |
   +----> Explicit structural relations and lexical groups
   |
   +----> Inventory lookup + provenance
   |
   +----> Optional phonetic interpretation
   |
   +----> Validation diagnostics
   |
   v
Serialization / explicit normalization
```

## Required boundaries

- Tokenization emits one `lexical-atom` per non-combining base scalar and attaches following Unicode combining marks to that atom. The token kind is `lexical-atom`; it does not claim phonological segmentation. Spacing modifier letters remain independent lexical atoms and expose their Unicode `baseCodePoint`; the parser does not infer modifier attachment or phonetic function. Multi-scalar phonetic units remain separate tokens unless an explicit structural rule applies, and require later source-backed interpretation.
- The syntax tree groups only explicit lexical patterns: adjacent tie-bar chains and consecutive tone-symbol runs.
- Tokens and syntax-tree nodes retain half-open source spans and exact raw source. Offsets are measured in UTF-16 code units against the original JavaScript string; the outer delimiter characters are included in the coordinate space. Nodes do not replace or merge the underlying token stream.
- The parser emits conservative, source-located warnings for orphan combining marks, dangling tie bars, and unmatched outer delimiters. The validator additionally checks that AST children cover the token stream exactly once, grouped nodes have the expected lexical shape, and token/node spans map back to the exact source. These checks do not claim full grammar validation.
- A tie-bar cluster is emitted only for a contiguous lexical-atom–tie-bar–lexical-atom chain. Dangling or interrupted markers remain individual nodes.
- A tone-symbol run is a contiguous lexical run. It does not claim a rising, falling, level, or other phonological contour.
- Combining marks following a lexical atom remain attached as source-ordered Unicode marks. A combining mark with no preceding lexical atom is preserved as an `orphan-combining-mark` token and receives a warning; it is never silently reinterpreted as a base symbol. These are structural grouping rules only.
- Inventory lookup reports records and their provenance; it does not upgrade unverified records. `resolveInventoryMatches()` checks exact registered sequences across contiguous parser-token spans, bounded by the inventory's maximum registered scalar length. It returns every match, including overlaps and ambiguous candidates; it does not merge tokens, select a longest match, normalize text, or cross source gaps.
- Analysis may expose only supported facts and must report their provenance.
- Validation distinguishes errors from warnings and allows unknown/extended notation.
- Serialization preserves the original source unless the caller explicitly requests a transformation.


## Reusable analysis context

`createAnalysisContext` accepts an already constructed inventory database and optional phonetic annotation database, diacritic interpretation database, source registry, and default inventory-system filter. It exposes `resolveMatches`, `resolveDetailed`, and `resolveEnriched` methods so callers can reuse the same validated database instances across expressions. Explicit per-call system filters override the context default. The context freezes its own configuration and rejects duplicate source IDs, but it does not rebuild or independently revalidate the supplied databases.


The analysis context also checks dependency identity: an optional phonetic or diacritic database must have been constructed against the exact inventory database instance supplied to the context. When a context source registry is supplied, metadata for source IDs present in both registries must agree; intentionally omitted IDs remain unresolved. These checks prevent accidental mixing of independently constructed datasets; they do not independently verify the truth of source claims.

## Analysis manifest

Each reusable analysis context exposes a frozen, versioned manifest describing the inventory and optional annotation datasets actually supplied, their declared identities and record counts, Unicode release/source/digest metadata when available, selected system filters, and the context source-ID set. `identityCoverage` is `complete` only when every included database has a declared dataset identity; otherwise it is `partial`. This is an identity-coverage indicator, not a claim of byte-for-byte reproducibility: declared identities are caller supplied, and only a provided source-file SHA-256 identifies exact source bytes. Canonical semantic-record fingerprints are computed separately and do not stand in for original source-file digests.


## Reproducible analysis input records

The analyzer exports `createAnalysisRecord(context, expression, metadata)`. Callers provide the exact parser package version and the parse options used to produce the expression. The record captures the original source text, a SHA-256 digest over source/notation/options, and a fingerprint-bearing dataset manifest. Parse options are caller-declared because the expression model does not currently retain the complete parser invocation. The record describes inputs and dataset state; it does not store analysis outputs, runtime/library environment, or guarantee bit-for-bit replay.


## Versioned analysis artifacts

The analyzer exports `createAnalysisArtifact(context, expression, metadata)`. It combines a reproducibility input record with the enriched inventory matches, parser diagnostics, and token count. All ambiguous inventory candidates are retained; the artifact does not choose a preferred interpretation. The artifact is a versioned in-memory snapshot, not yet a persistence format or a guarantee of replay: runtime details, dependency lock state, analysis implementation version, and a stable cross-version serialization contract remain future work.
