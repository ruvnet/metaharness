# ADR-325: mcp-scan enables on any declared MCP surface and fails closed on unparseable config

## Status

**Status**: Proposed
**Date**: 2026-11-13
**Project**: `ruvnet/metaharness`
**Related**: #286, #276, #280, ADR-022 (MCP primitive)

## Context

`scanMcp()` in `packages/create-agent-harness/src/mcp-scan.ts` decides whether a harness exposes MCP at all (`mcpEnabled`). Everything else in the scan, and every downstream caller (`threat-model.ts` `mcpInUse`, `score.ts`, `oia-manifest.ts`), keys off that one boolean. #276 pinned the three registration surfaces as OR'd with no precedence. It did not decide two inconsistencies, tracked as #286 and as the workaround added for #280:

1. **Asymmetric "declared" test.** A top-level `.mcp.json` enables MCP by presence alone, so `{}` and `{"mcpServers": {}}` count. `.claude/settings.json` enables MCP only when `mcpServers` is non-empty, so the same empty map there means "MCP absent". The same input gets two verdicts depending on the file it lives in.
2. **Parse errors fail open.** `readJson` returns `undefined` on a `JSON.parse` error, which is the same value as "file does not exist". A `.mcp.json` with a trailing comma or a merge-conflict marker is scanned as if it were not there, and a real, ungoverned server registration produces `mcp-disabled` (info). `oia-manifest.ts` (~line 89) already works around this by ORing a raw `existsSync('.mcp.json')` back in, which shows the scanner's answer is not trusted.

This is a security gate. A false positive ("no policy" on a placeholder file) costs a developer one line to fix. A false negative ships an ungoverned MCP server with a clean report. #286 offers two options: (a) any surface enables the scan, or (b) only a surface that declares at least one server does. Option (b) requires correctly parsing every surface, which is exactly what fails open today.

## Decision

Adopt option (a): the scan is enabled when an MCP surface is **declared**, not when it is **populated**.

1. **Surface-presence rule.** `mcpEnabled` is true when any of the following holds:
   - `.harness/mcp-policy.json` exists.
   - `.mcp.json` exists, regardless of content (`{}`, `{"mcpServers": {}}`, unparseable).
   - `.claude/settings.json` contains an `mcpServers` key, with any value including `{}`.

   `.claude/settings.json` without an `mcpServers` key is general host configuration, not an MCP surface, and does not enable the scan on its own.

2. **Unparseable files are findings, not absence.** `readJson` must distinguish three outcomes: absent, parsed, and present-but-unparseable. "Parsed" means the top-level JSON value is an object. Presence is checked without following symlinks, so a dangling link counts as present. A file that is not valid JSON, is a directory or an unreadable entry, or parses to `null`, a number, a boolean, a string or an array is **unparseable**: it carries no readable governance, so it cannot be treated as a falsy pass. An unparseable `.harness/mcp-policy.json` or `.mcp.json` sets `mcpEnabled = true` and emits a finding:
   - `id: 'unparseable-mcp-config'`, `severity: 'high'`, with the offending relative path in `detail`.
   - Checks that need the parsed content of that file are skipped. For an unparseable policy, no field-level policy findings are emitted, and `no-policy` is not emitted either, since the file exists; the unparseable finding carries the HIGH severity.

3. **Unparseable `.claude/settings.json` is treated as an MCP surface.** If the file exists but cannot be parsed, we cannot prove it lacks an `mcpServers` key, so absence is unprovable and the scan fails closed: `mcpEnabled = true` plus the same `unparseable-mcp-config` (high) finding. Rationale: the cost of this false positive is one fix to a broken JSON file that Claude Code itself would also fail to load; the cost of the alternative is a silent miss on exactly the file shape #280 showed is a real registration path. The "settings without `mcpServers` is not a surface" carve-out in item 1 applies only to settings that parse. Settings is also unparseable when its `permissions` block is malformed (not an object, or `allow`/`deny` present but not arrays): its governance cannot be read, and the scanner would otherwise crash or silently skip the rules.

4. **Downstream callers inherit the rule.** `threat-model.ts`, `score.ts` and `oia-manifest.ts` continue to consume `scanMcp(dir).mcpEnabled` and add no surface logic of their own. The extra `|| existsSync('.mcp.json')` in `oia-manifest.ts` becomes redundant but harmless and may be removed later without behavior change.

5. **Tests.** `__tests__/mcp-scan.test.ts` pins, per surface: empty stub, empty `mcpServers`, populated, and unparseable (including settings.json with and without an `mcpServers` key), plus the existing duplicate-registration and no-surface cases.

## Consequences

- An empty `.mcp.json` stub, or `{"mcpServers": {}}` in settings.json, with no `.harness/mcp-policy.json` now reports `no-policy` (HIGH). This is the intended, cheaper false positive. Adding a policy, or deleting the stub, clears it.
- A malformed `.mcp.json` / policy / settings.json now produces a visible HIGH finding instead of `mcp-disabled`, so downstream `worst`, threat-model and score outputs change for those inputs. The previous silent pass was a bug.
- Harnesses whose settings.json is valid and has no `mcpServers` key are unaffected.
- `ScanReport` shape is unchanged; only a new finding id (`unparseable-mcp-config`) is added. Consumers that switch on finding ids should treat unknown ids as findings by severity.
- `readJson` gains a three-state result, so every call site in `mcp-scan.ts` must be updated; `package.json` read errors stay non-fatal because `package.json` is not an MCP surface.
- Option (b) (enable only when a server is declared) is rejected: it would need the same parsing that currently fails open, and it would turn a stub that is about to grow servers into a silent pass.
