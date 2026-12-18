# Unicode data ingestion

## Scope

Shakeflake can ingest the structural fields of Unicode's `UnicodeData.txt`.
This dataset describes Unicode code points and character properties. It does
not define IPA membership, extIPA membership, phonetic value, or articulatory
features. Those claims must come from separately reviewed phonetic sources.

## Parsed fields

The parser reads the 15 semicolon-separated fields defined by the Unicode
Character Database format: code point, name, general category, canonical
combining class, bidirectional class, decomposition mapping, numeric fields,
bidirectional mirrored flag, legacy name/comment, and simple case mappings.

Empty fields are represented as `null` where appropriate. Numeric values are
kept as strings because the UCD format permits values that should not be
coerced into JavaScript floating-point numbers for authoritative storage.

## Range records

Paired `<..., First>` and `<..., Last>` records are represented as a
`UnicodeDataRange`. The parser does not expand these ranges. This avoids
unnecessary memory growth and preserves the source's range representation.

## Code points and scalar values

UnicodeData records may describe surrogate code points. Therefore the UCD
parser accepts code points in the full range U+0000..U+10FFFF, including
surrogates. Shakeflake's text-processing APIs must separately enforce Unicode
scalar-value rules when iterating actual text.

## Fetching a versioned source snapshot

Use an explicit released Unicode version; never fetch the moving `latest`
endpoint for a reproducible snapshot:

```sh
pnpm ucd:fetch -- --version 16.0.0
```

The command downloads
`https://www.unicode.org/Public/<version>/ucd/UnicodeData.txt`, validates
UTF-8, record shape, strictly increasing code points, and paired range
records, then writes:

- `data/unicode/<version>/UnicodeData.txt`
- `data/unicode/<version>/manifest.json`

The manifest records the source URL, retrieval timestamp, SHA-256 digest,
byte length, record count, and integrity method. For a stronger independent
check, supply a SHA-256 digest obtained from a trusted release artifact:

```sh
pnpm ucd:fetch -- --version 16.0.0 --sha256 <64-hex-digest>
```

Without an expected digest, the script records that only HTTPS transport and
structural validation were performed. Do not treat that as an independently
verified checksum. Do not commit a snapshot until its version and digest have
been reviewed.

## Data provenance

A generated or imported UCD snapshot must record the exact Unicode version,
source URL, retrieval date, and checksum. Do not use the moving `latest`
endpoint as the sole version identifier for a committed data snapshot.

## Explicit non-goals

- Inferring IPA or extIPA membership from Unicode blocks, names, or categories.
- Inferring phonetic features from Unicode properties.
- Applying Unicode normalization automatically during parsing.
- Treating canonical combining class as a phonetic diacritic classification.
