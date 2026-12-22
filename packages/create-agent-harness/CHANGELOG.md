# 0.4.28 — 2026-12-22

`metaharness <name> --from-existing <dir> --yes` now performs the eject; it used to detect the project, exit 0 and write nothing. Without `--yes` it prints the plan. Binary files and executable bits survive the copy, `mcp__claude-flow__*` tool names follow the renamed server, and local-only settings and symbolic links are skipped.

# 0.4.27 — 2026-12-11

Pin `@metaharness/darwin` to `0.16.1` (was `0.13.1`). `0.13.0`–`0.16.0` let Tier-2 (`sandboxMode: agent`) variants open network connections; `0.16.1` runs the Tier-2 child under an OS network sandbox (bubblewrap on Linux, `sandbox-exec` on macOS) and refuses where it cannot be verified (Windows, Linux without `bwrap`). The jump also brings the darwin changes of `0.14.0`–`0.16.0`; the `metaharness-darwin` bin and its CLI are unchanged. No API changes in `metaharness`.

# 0.4.26 — 2026-12-08

Pin `@metaharness/redblue` to `0.1.9`, which redacts every occurrence of a repeated credential in RedBlue reports (earlier versions scrubbed only the first). No API changes.

# 0.4.25 — 2026-11-22

Hardening: `harness diag` and `harness validate` now read only data (manifest, package.json version) from the directory they inspect and probe the kernel backend with the CLI's own `@metaharness/kernel`. `analyze` / `analyze-repo` / `from-repo` read high-signal files only when they are regular files inside the repo, and refuse to write `repo-profile.json` / `harness-plan.json` through a symlink or other non-regular file. No API changes.

# 0.4.24 — 2026-11-19

Pin `@metaharness/redblue` to `0.1.8` (adds the blue-team defense layer; the `dispatch` entry is unchanged). Ship the evaluated Dream scoring fixes merged since 0.4.23: threat-model tool counts (#479) and `secretsReachable` (#459), `scoreMcpSafety` reading `settings.json` (#502), SBOM component hashes (#445), manifest-only test credit (#489, #451), empty test directories (#435), `hasCi` prose (#464), and the prime-agent `SANDBOX-REQUIRED.md` in both scaffold mirrors (#461). No API changes.

# 0.4.23 — 2026-11-10

Pin the six `@metaharness/*` dependencies to exact versions: `avo` 0.2.1, `darwin` 0.13.1, `flywheel` 0.1.14, `redblue` 0.1.7, `turn-credit` 0.1.1, `weight-eft` 0.1.3. The old 0.x caret ranges never crossed a minor line, so `^0.1.4` kept every install on `@metaharness/avo` 0.1.5 after 0.2.x shipped. All six stay required dependencies. No API changes: the `dispatch(sub, args)` entry point metaharness calls is unchanged in every pinned version. `__tests__/pinned-deps.test.ts` guards the exact pins and loads each package for real through `metaharness <verb>`.

# 0.4.20 — 2026-11-05

Security: depend on `@metaharness/darwin` `^0.13.0` (the previous `^0.10.0` range only resolved 0.10.x, so fixes in later darwin releases never reached installs), and scaffold new harnesses with `@metaharness/darwin` `^0.13.0` instead of `^0.8.0`. `--with-wasm` now invokes `wasm-pack` with an argument array instead of a shell string. See GHSA-mjwg-5fm3-fx2p.

# 0.4.19 — 2026-10-21

Correct repository metadata for npm provenance. Includes the Dream integration prepared in 0.4.18, whose publication was rejected before any package was published.

Also: generated harnesses now ship an executable MCP runtime (`assets/generated-mcp.mjs`) covered by installed-package journey tests; `upgrade` rejects symbolic-link and unsafe paths, never truncates an existing `.rej` proposal, creates files exclusively, and writes structured config (JSON/TOML/YAML) conflicts as `.rej` files so active policy stays parseable.

# 0.4.18 — 2026-10-21

Integrate Dream CLI and MCP policy fixes, preserve overlays on upgrade, and recognize OpenClaw doctor artifacts.

# Changelog
