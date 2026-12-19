# Coverage and verification status

This document is the source of truth for what Shakeflake currently claims to support.

| Area | Current state | Notes |
|---|---|---|
| Unicode scalar iteration | Implemented | Uses JavaScript code-point iteration. |
| UnicodeData parsing | Initial implementation | Parses the 15 UCD fields and preserves First/Last ranges; no phonetic meaning is inferred. |
| Explicit Unicode normalization | Implemented | Caller selects NFC/NFD/NFKC/NFKD. |
| Grapheme segmentation | Implemented with runtime support | Uses Intl.Segmenter; fallback is intentionally conservative. |
| Loss-preserving source retention | Initial implementation | Serializer returns the original source. |
| IPA inventory | Seed only; indexed | Not complete; current entries are explicitly unverified. |
| IPA diacritics | Semantic schema initial implementation | Explicit source-backed interpretations can be indexed; no authoritative interpretation data populated. |
| extIPA inventory | Not implemented | Requires authoritative extIPA source review. |
| Inventory indexing | Initial implementation | Exact-sequence, code-point, ID, and system indexes; validation and optional literal Unicode joins. |
| Phonetic annotation schema | Initial implementation | Partial consonant/vowel descriptions with inventory links and source validation; no authoritative annotations populated. |
| Diacritic interpretation schema | Initial implementation | Requires an explicitly classified diacritic inventory entry, target scope, operation, and provenance; no application engine. |
| Phonetic feature analysis | Not implemented | No feature inference is currently performed. |
| Diacritic application/composition | Not implemented | No automatic effects, ordering, or composition rules. |
| Full IPA/extIPA grammar | Not implemented | Current parser is a conservative structural prototype. |
| Conformance suite | Initial tests | Must be expanded from authoritative examples and edge cases. |

Do not describe Shakeflake as fully IPA/extIPA compliant until each row has explicit evidence and passing conformance coverage.
