# metaharness 0.4.26: RedBlue credential redaction fix

Package: `metaharness@0.4.26` only.

## Security fix

- Pins `@metaharness/redblue` to `0.1.9`, which redacts every occurrence of a repeated credential in RedBlue reports, telemetry and HackerOne drafts. `0.4.25` and earlier ship redblue `0.1.8` or older, which scrubbed only the first occurrence.

If you share RedBlue reports externally, upgrade and regenerate them, or scrub them independently. There is no evidence that a live credential was exposed.

No API changes.
