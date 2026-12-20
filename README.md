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
