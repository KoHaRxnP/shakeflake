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

- Tokenization identifies structural tokens; it does not claim every sequence is valid IPA.
- The syntax tree groups only explicit lexical patterns: adjacent tie-bar chains and consecutive tone-symbol runs.
- Syntax-tree nodes retain token-index spans and exact raw source. They do not replace or merge the underlying token stream.
- A tie-bar cluster is emitted only for a contiguous segment–tie-bar–segment chain. Dangling or interrupted markers remain individual nodes.
- A tone-symbol run is a contiguous lexical run. It does not claim a rising, falling, level, or other phonological contour.
- Combining marks not recognized as standalone structural syntax remain attached to the preceding segment as source-ordered Unicode marks. This is a structural grouping rule only.
- Inventory lookup reports records and their provenance; it does not upgrade unverified records.
- Analysis may expose only supported facts and must report their provenance.
- Validation distinguishes errors from warnings and allows unknown/extended notation.
- Serialization preserves the original source unless the caller explicitly requests a transformation.
