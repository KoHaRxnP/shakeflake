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
