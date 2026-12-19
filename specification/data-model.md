# Shakeflake data model (initial)

## Principles

- Preserve exact input independently of interpretation.
- Store Unicode code points as scalar values, not UTF-16 code units.
- Distinguish Unicode character names from phonetic labels.
- Distinguish IPA membership, extIPA membership, and Unicode availability.
- Attach provenance to every interpreted inventory entry.
- Represent unknown notation without data loss.

## Inventory entry

An entry has a stable project identifier, exact Unicode sequence, system membership, broad kind, optional source-backed label, code points, and provenance. The current inventory is a small implementation seed, not a complete IPA/extIPA database.

## Normalization

Parsing MUST NOT normalize input implicitly. NFC/NFD/NFKC/NFKD are explicit transformations producing new strings. The original source remains available for lossless serialization.

## Interpretation boundary

A Unicode combining mark is not automatically an IPA diacritic. Unicode properties support text processing; phonetic meaning must come from an authoritative phonetic source and an explicitly reviewed mapping.

## Inventory indexes

`createInventoryDatabase()` builds exact-sequence, code-point, stable-ID, and
system indexes over explicitly curated entries. It validates that each entry's
stored code-point list exactly matches its literal Unicode sequence and can
validate provenance source IDs against a supplied source registry.

When a Unicode database is supplied, `resolveUnicode()` performs a literal
code-point join and returns Unicode names/categories as Unicode metadata only.
It does not derive IPA/extIPA membership, labels, or phonetic features. Multiple
inventory entries may intentionally share a sequence; lookup therefore returns
a list rather than assuming a one-to-one mapping.

## Phonetic annotations

Phonetic descriptions are separate, provenance-bearing annotations linked to
inventory entry IDs. The initial schema supports partial consonant and vowel
descriptions; omitted properties mean "not specified", not a guessed default.
Annotations require known source IDs, and a `verified` annotation requires a
source locator. Multiple annotations may refer to one inventory entry so that
conflicting analyses can be represented rather than silently overwritten.

## Diacritic interpretations

Diacritic symbols are inventory entries explicitly classified with
`kind: "diacritic"`. Their phonetic interpretations are stored separately in
the diacritic interpretation database and require a link to such an entry,
a declared target scope and operation, a non-empty source-backed description,
and provenance. Multiple interpretations may coexist for one symbol.

A Unicode combining-mark property does not create an inventory entry, classify
a symbol as a diacritic, or supply its phonetic meaning. The schema currently
stores explicit claims; it does not apply diacritics to segments or infer
feature changes. No authoritative diacritic interpretations are populated yet.

The current controlled vocabularies are data-model foundations, not claims
that inventory or feature coverage is complete. No phonetic annotations are
populated automatically from Unicode names, categories, or code-point properties.
