# @metaharness/redblue 0.1.9: redact every repeated credential

Package: `@metaharness/redblue@0.1.9` only.

## Security fix

- `redact()` replaced only the first occurrence of each credential pattern (OpenAI/OpenRouter keys, AWS access keys, GitHub tokens, bearer tokens, private-key headers). A secret that appeared more than once in target output survived in stored telemetry, forwarded evidence and HackerOne report drafts. Every occurrence is now scrubbed (#565, #566).
- `assertNoLiveCredential()` is unchanged. The credential patterns it tests stay non-global, so it keeps no state between calls.

If you used RedBlue before 0.1.9, hold any report prepared for external sharing until it is regenerated with 0.1.9 or scrubbed independently. There is no evidence that a live credential was exposed.

No API changes.
