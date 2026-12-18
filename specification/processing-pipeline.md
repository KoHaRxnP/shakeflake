# Processing pipeline

The intended pipeline is:

```text
Source text
   |
   v
Unicode-aware segmentation
   |
   v
Loss-preserving syntax representation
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

- Segmentation identifies Unicode text units; it does not decide phonetic meaning.
- Parsing identifies structural tokens; it does not claim every sequence is valid IPA.
- Inventory lookup reports records and their provenance; it does not upgrade unverified records.
- Analysis may expose only supported facts and must report their provenance.
- Validation distinguishes errors from warnings and allows unknown/extended notation.
- Serialization preserves the original source unless the caller explicitly requests a transformation.
