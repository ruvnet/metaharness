# @metaharness/example-floo

MetaHarness SDK showcase - Floo app deployment agent (remote MCP, managed Postgres, auth, scheduled jobs and storage, verification-gated).

**Supported environments:** Node.js 20+ on Linux, macOS and Windows. The scaffold runs `npx metaharness@latest`, so the first run needs network access. There is no SDK to install: Floo is reached through its remote MCP server, pre-wired in the scaffolded `.mcp.json`.

## Quickstart

```bash
npx @metaharness/example-floo my-bot
cd my-bot && npm install
cp .env.example .env   # then fill in: FLOO_KEY
npm run doctor
# then in your host run:  /floo-deploy "<your request>"
```

## Reference

**Build and run production web apps with your agent: hosting, Postgres, auth, scheduled jobs and storage, managed through MCP.**

> **Illustrative output disclaimer**: This package scaffolds an *example* agent harness. The agent prompts and MCP policy shown in generated files are illustrative and demonstrate the integration pattern; review Floo's documentation before pointing an agent at production apps.

[![npm version](https://img.shields.io/npm/v/@metaharness/example-floo?label=npm)](https://www.npmjs.com/package/@metaharness/example-floo)
[![npm downloads](https://img.shields.io/npm/dm/@metaharness/example-floo)](https://www.npmjs.com/package/@metaharness/example-floo)
[![license](https://img.shields.io/npm/l/@metaharness/example-floo)](./LICENSE)
[![node](https://img.shields.io/node/v/@metaharness/example-floo)](https://nodejs.org/)
[![built with metaharness](https://img.shields.io/badge/built%20with-metaharness-6E40C9)](https://github.com/ruvnet/agent-harness-generator)

---

## Intro

`@metaharness/example-floo` is one package in the [MetaHarness SDK showcase series](https://github.com/ruvnet/agent-harness-generator/blob/main/docs/adrs/ADR-051-third-party-sdk-showcase-examples.md) (ADR-051). Running it with `npx` scaffolds a ready-to-run agent harness pre-wired to [Floo](https://getfloo.com), a platform that runs agents' web apps in production with managed Postgres, sign-in for people and agents, scheduled jobs, file storage, secrets/env and logs, all managed through its MCP server and API. Floo also runs isolated code-execution sandboxes through its API.

**What it is**: a scaffold that drops a three-agent harness (planner, executor, verifier) into a new directory, configured for the host of your choice (Claude Code, Codex, Copilot, GitHub Actions, and others), plus a `.mcp.json` pointing at Floo's remote MCP server. Inspection is read-only by default; deploys and other writes need an explicit opt-in.

**What it is not**: a Floo client library. All Floo operations go through the remote MCP server's tools, discovered on connect.

## Features

- **Remote MCP, zero install**: `.mcp.json` registers the `floo` server at `https://api.getfloo.com/mcp` (Streamable HTTP) with `Authorization: Bearer ${FLOO_KEY}`; OAuth is also supported by the server for hosts that prefer it.
- **Tiered routing**: cheap tier plans and verifies, frontier tier executes.
- **MCP default-deny**: `.harness/mcp-policy.json` grants only inspection (apps, deploys, logs, sandboxes); deploys, env/secret changes, database migrations, storage writes and sandbox execution are denied until `--allow-mutations`.
- **Verification gate**: the verifier reads back app and deploy state from Floo before reporting success.
- **Secrets via environment only**: `FLOO_KEY` is never written to scaffolded files.

## Quickstart

```bash
# Single host (default: claude-code)
npx @metaharness/example-floo my-bot

# All supported hosts at once
npx @metaharness/example-floo my-bot --host all
```

Then `cd my-bot && npm install`, copy `.env.example` to `.env`, set `FLOO_KEY`, and run `npm run doctor`.

## Configuration

### Required environment variables

| Variable | Purpose |
|---|---|
| `FLOO_KEY` | Your Floo API key, sent to `https://api.getfloo.com/mcp` as `Authorization: Bearer <key>` |

### Optional environment variables

| Variable | Purpose |
|---|---|
| `FLOO_DEFAULT_APP` | Default Floo app name the planner targets when `--app` is not given |

See the [Floo MCP guide](https://getfloo.com/docs/guides/mcp) for key setup and the full tool list.

## Usage

### Slash command

```text
/floo-deploy "list my apps and their latest deploy status"
/floo-deploy "deploy this app with managed Postgres and a nightly cleanup job" --allow-mutations
```

### Representative prompt (no slash command)

```text
Use the floo MCP server to check why the latest deploy of my app failed,
and summarise the relevant log lines. Do not redeploy.
```

### Enabling write operations (explicit opt-in)

Deploys and other mutations are blocked until the harness is initialised with `--allow-mutations`:

```bash
npx @metaharness/example-floo my-bot --allow-mutations
```

## Safety

- Read-only by default: without `--allow-mutations`, only inspection of apps, deploys, logs and sandboxes is granted by the MCP policy.
- `FLOO_KEY` comes from the environment only and is never written to scaffolded files or printed.
- Every MCP call is recorded in `.harness/audit.jsonl`.
- The verifier reads back live app/deploy state before any success is reported.

## How it works

### Agents and routing

| Agent | Tier | Role |
|---|---|---|
| `floo-planner` | haiku | Turns the goal into a JSON plan of Floo MCP calls; flags `mutation_required` |
| `floo-executor` | sonnet | Executes the plan through the `floo` MCP server |
| `floo-verifier` | haiku | Reads back app/deploy state and issues a PASS/FAIL verdict |

### MCP policy - granted tools (default read-only)

Granted: list/get apps, list deploys, read logs, list sandboxes. Denied by default: create/delete apps, create deploys, set env/secrets, database migrations, scheduled-job creation, storage upload/delete, sandbox creation/execution. The policy file labels capabilities as `floo.*`; map them to the exact tool names the Floo MCP server advertises on connect.

## Links

- Floo: https://getfloo.com
- Floo MCP guide: https://getfloo.com/docs/guides/mcp
- ADR-051 (examples program): https://github.com/ruvnet/agent-harness-generator/blob/main/docs/adrs/ADR-051-third-party-sdk-showcase-examples.md
- MetaHarness generator: https://github.com/ruvnet/agent-harness-generator
