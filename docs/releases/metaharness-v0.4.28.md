# metaharness 0.4.28: eject from an existing ruflo project works

Package: `metaharness@0.4.28` only.

- `metaharness <name> --from-existing <dir> --yes` now writes the harness. Before, it detected the project, exited 0 and wrote nothing. Without `--yes` it prints the plan.
- Binary files and executable bits survive the copy, and `mcp__claude-flow__*` tool names follow the renamed MCP server.
- `.claude/settings.local.json`, `.claude/.credentials.json`, local worktrees and symbolic links are left behind and listed.
- `npx ruflo` commands become `npx <name>`. Eject lists the files that do this: that npm package may not exist, or may belong to someone else, until you publish it.

Memory and witness migration (ADR-016) is not part of this release.
