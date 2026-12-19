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
- Recognized tie bars, length marks, tone letters, and stress marks are lexical token classes only. Their presence does not validate a sequence or assign a phonetic feature.
- Combining marks not recognized as standalone structural syntax remain attached to the preceding segment as source-ordered Unicode marks. This is a structural grouping rule only.
- Inventory lookup reports records and their provenance; it does not upgrade unverified records.
- Analysis may expose only supported facts and must report their provenance.
- Validation distinguishes errors from warnings and allows unknown/extended notation.
- Serialization preserves the original source unless the caller explicitly requests a transformation.
