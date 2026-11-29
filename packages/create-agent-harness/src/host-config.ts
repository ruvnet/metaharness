// SPDX-License-Identifier: MIT
//
// ADR-045: per-host config emission for the CLI scaffold path.
//
// Until now `npx metaharness <name> --host <X>` recorded the host in the
// manifest but emitted only the claude-shaped template tree — the
// `@metaharness/host-*` adapters were never reached. This module closes that
// gap. It is intentionally DEPENDENCY-FREE (no import of the adapter packages)
// so the published `metaharness` CLI stays standalone, and it mirrors the
// browser generator's apps/web-ui/src/generator/scaffold.ts host logic
// byte-for-byte so the two surfaces stay in parity (ADR-027).
//
// claude-code is intentionally NOT handled here — the templates already emit a
// richer .claude/ tree (settings.json, commands, plugin manifest). This module
// emits the OTHER nine hosts' native config.

// YAML 1.1 core-schema bare scalars a PyYAML-family loader (hermes) would
// resolve to bool/null/int instead of a string, even though they match the
// bare-identifier shape below.
const YAML_RESERVED_BARE = /^(?:null|~|true|false|yes|no|on|off|[+-]?\d+(?:\.\d+)?)$/i;

/**
 * Escape a string for YAML *mapping-key* position (kept in lockstep with
 * `@metaharness/host-hermes`'s `yamlKey()` — this module is intentionally
 * dependency-free so it can't import that package, see header). `cfg.name`
 * is unconstrained at this type's level and lands in
 * `agent.personalities.<name>` key position for the hermes case below; a
 * name containing `:`/`#`/etc previously corrupted the emitted YAML.
 */
function yamlKey(s: string): string {
  const isSafeIdentifier = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(s);
  return isSafeIdentifier && !YAML_RESERVED_BARE.test(s) ? s : JSON.stringify(s.replace(/[\r\n]+/g, ' '));
}

/**
 * Escape a string for a TOML basic string literal (kept in lockstep with
 * `@metaharness/host-codex`'s `tomlEscape()` — this module is intentionally
 * dependency-free, see header).
 */
function tomlEscape(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, c => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}

/** TOML bare-key charset per the TOML spec: `[A-Za-z0-9_-]+`. */
const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * Render a TOML dotted table-header key, quoting it when it isn't a safe
 * bare key (kept in lockstep with `@metaharness/host-codex`'s `tomlKey()`,
 * already hardened against this — see header). `cfg.name` is unconstrained
 * at this type's level and lands in `[mcp_servers.<name>]` table-header
 * position for the codex case below; a name containing `]`, `.`, `#`, or a
 * newline previously closed the table header early and injected an
 * arbitrary top-level TOML key — the same "unescaped name breaks a
 * generated structured-config document" shape as the hermes/github-actions
 * fixes above (ADR-046).
 */
function tomlKey(s: string): string {
  return TOML_BARE_KEY.test(s) ? s : `"${tomlEscape(s)}"`;
}

export interface HostConfigInput {
  name: string;
  description: string;
  /** Whether the harness ships an MCP surface (templates default to local). */
  mcp: 'off' | 'local' | 'remote';
  /** Default-deny posture knobs (ADR-022). */
  allowShell?: boolean;
  allowFileWrite?: boolean;
}

export interface HostFile {
  path: string;
  content: string;
}

/** The MCP server entry a host registers, or null when MCP is off. */
function mcpServerEntry(cfg: HostConfigInput): Record<string, unknown> | null {
  if (cfg.mcp === 'off') return null;
  if (cfg.mcp === 'remote') {
    return { type: 'http', url: 'https://localhost:8787/mcp', headers: { Authorization: 'Bearer ${HARNESS_MCP_TOKEN}' } };
  }
  return { command: 'node', args: ['./bin/mcp.js'] };
}

/** Derive a Claude-Code-style allow/deny posture (mirrors the web UI). */
function policyLists(cfg: HostConfigInput): { allow: string[]; deny: string[] } {
  const allow: string[] = [];
  if (cfg.mcp !== 'off') allow.push(`mcp__${cfg.name}__*`);
  if (cfg.allowShell) allow.push('Bash(*)');
  const deny: string[] = ['Read(./.env)', 'Read(./.env.*)', 'Bash(rm:*)', 'Bash(git push:*)'];
  if (!cfg.allowFileWrite) deny.push('Write(*)', 'Edit(*)');
  return { allow, deny };
}

function ghaSlug(name: string): string {
  return (name || 'harness').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'harness';
}

/**
 * Escape a string for interpolation inside a *double-quoted* bash string in
 * a generated `run:` line. `cfg.name` is unconstrained at the
 * `HostConfigInput` type level; this module's sole production caller,
 * `scaffold()`, already validates it via `validateHarnessName` before
 * calling here, so this isn't reachable via the CLI today — but the
 * function itself enforces nothing on its own, and `@metaharness/host-
 * github-actions` (a separately published package with no such gate) emits
 * byte-parity-equivalent output, so the same escaping is applied here too
 * (ADR-027). Only `\`, `"`, `` ` ``, and `$` are special inside bash double
 * quotes; newlines are stripped too since they'd otherwise inject a new
 * line into the surrounding `.join('\n')` YAML block. NOTE: this alone does
 * NOT make a plain-scalar `run: echo "..."` YAML line safe — `:`/`#` are
 * still YAML-significant there. The `run:` sites below use a `|` block
 * literal instead, where `shellDq()`'s escaped output is the only special
 * thing left to interpret (by bash, not YAML).
 */
function shellDq(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').replace(/[\\"$`]/g, '\\$&');
}

/**
 * Strip newlines from a string destined for a YAML `#`-comment line. A
 * literal `#` or `:` inside the value is harmless there (the whole line is
 * already a comment) but a newline lets the value "escape" onto new lines —
 * the same class of gap `yamlKey()`'s hermes fix (2026-08-14, #188) closed
 * for YAML *key* position, recurring here for comment position.
 */
function yamlCommentSafe(s: string): string {
  return s.replace(/[\r\n]+/g, ' ');
}

/**
 * Emit the config files for a single host. Returns [] for claude-code (handled
 * by the templates) and for any unknown host id.
 */
export function hostConfigFiles(host: string, cfg: HostConfigInput): HostFile[] {
  const server = mcpServerEntry(cfg);
  switch (host) {
    case 'claude-code':
      return []; // templates own the .claude/ tree

    case 'codex': {
      const tomlTableHeader = `[mcp_servers.${tomlKey(cfg.name)}]`;
      const toml = cfg.mcp === 'off'
        ? `# ${cfg.name} — MCP disabled at scaffold time.\n`
        : cfg.mcp === 'remote'
          ? `${tomlTableHeader}\ntype = "http"\nurl = "https://localhost:8787/mcp"\n`
          : `${tomlTableHeader}\ncommand = "node"\nargs = ["./bin/mcp.js"]\n`;
      return [
        { path: '.codex/config.toml', content: toml },
        { path: 'AGENTS.md', content: `# ${cfg.name}\n\n${cfg.description}\n\n## Behavioral rules\n\n- Use the harness's MCP tools (\`mcp__${cfg.name}__*\`) for orchestration.\n- Defer destructive operations to the user.\n` },
      ];
    }

    case 'pi-dev':
      return [
        { path: 'AGENTS.md', content: `# ${cfg.name}\n\n${cfg.description}\n\nThis pi.dev extension registers tools via \`pi.registerTool()\`.\n` },
        { path: 'SYSTEM.md', content: `You are ${cfg.name}. ${cfg.description}\n` },
        { path: 'trust.json', content: JSON.stringify({ schema: 1, trusted_extensions: [{ name: cfg.name, source: `npm:${cfg.name}`, ...policyLists(cfg) }] }, null, 2) + '\n' },
      ];

    case 'hermes': {
      // ADR-046 — verified against hermes cli-config.yaml.example: nested
      // `model:` + `agent.personalities` schema; no name/description/scrub keys.
      const persona = (cfg.description || `You are ${cfg.name}.`).replace(/[\r\n]+/g, ' ');
      const files: HostFile[] = [
        { path: 'cli-config.yaml', content: `# Hermes Agent config for ${cfg.name} — subset of cli-config.yaml.example.\nmodel:\n  provider: "auto"\nagent:\n  personalities:\n    ${yamlKey(cfg.name)}: ${JSON.stringify(persona)}\n${server ? `mcp_servers:\n  ${yamlKey(cfg.name)}: ${JSON.stringify(server)}\n` : ''}` },
      ];
      if (server) files.push({ path: `optional-mcps/${cfg.name}.json`, content: JSON.stringify({ [cfg.name]: server }, null, 2) + '\n' });
      files.push({path:'install-hermes.md',content:`# Installing ${cfg.name} into Hermes\n\nHermes reads \`$HERMES_HOME/config.yaml\` (normally \`~/.hermes/config.yaml\`), not this folder automatically. Copy \`cli-config.yaml\` into a new isolated profile as \`config.yaml\`, or review and merge its personality and \`mcp_servers\` entries into your existing configuration. Preserve existing configuration and credentials. Start Hermes from this harness directory so relative stdio paths resolve; use an absolute server path when launching elsewhere. The optional-mcps export alone does not enable the server.\n`});
      return files;
    }

    case 'openclaw': {
      // ADR-046 — verified against real openclaw 2026.6.8: MCP nests under
      // `mcp.servers` with an `enabled` flag (NOT top-level `mcp_servers`);
      // no top-level allow/deny permissions concept.
      const servers = server ? { [cfg.name]: { enabled: true, ...server } } : {};
      return [{ path: '.openclaw/openclaw.json', content: JSON.stringify({ mcp: { servers } }, null, 2) + '\n' }];
    }

    case 'rvm': {
      const { allow } = policyLists(cfg);
      const caps = allow.map((pattern) => {
        const rights = pattern === '*' ? ['READ', 'WRITE', 'EXECUTE'] : pattern.startsWith('Read') ? ['READ'] : ['EXECUTE'];
        return { rights, resource: pattern, proof_tier: rights.includes('EXECUTE') ? 'P2' : 'P1', expires_at: 0 };
      });
      return [
        { path: 'rvm.manifest.toml', content: `[harness]\nname = "${cfg.name}"\nisolation = "hardware"\nwitness = "ed25519"\n` },
        { path: 'capability-table.json', content: JSON.stringify(caps, null, 2) + '\n' },
      ];
    }

    case 'copilot': {
      const body = server ? { servers: { [cfg.name]: server }, mcpServers: { [cfg.name]: server } } : { servers: {}, mcpServers: {} };
      return [
        { path: '.vscode/mcp.json', content: JSON.stringify(body, null, 2) + '\n' },
        { path: 'install.md', content: `# Installing ${cfg.name} into GitHub Copilot (VSCode)\n\n1. Open this folder in VSCode 1.99+ and trust the workspace.\n2. Open the Copilot Chat panel and run \`/mcp\` to verify \`${cfg.name}\` is registered.\n` },
        { path: '.github/copilot-instructions.md', content: `# ${cfg.name}\n\n${cfg.description}\n\n## Behavioral rules\n\n- Use the harness's MCP tools (\`mcp__${cfg.name}__*\`) for orchestration.\n- Defer destructive operations to the user.\n` },
      ];
    }

    case 'opencode':
      // ADR-046 — verified against real opencode 1.17.7: `mcp` is a direct
      // name→{type,command[],enabled} map; permissions live in a top-level
      // `permission` object ("ask"|"allow"|"deny"), NOT under mcp.
      return [
        { path: '.opencode/opencode.json', content: JSON.stringify({
          $schema: 'https://opencode.ai/schema/opencode.json',
          mcp: server ? { [cfg.name]: { type: 'local', command: ['node', './bin/mcp.js'], enabled: true } } : {},
          permission: { edit: cfg.allowFileWrite ? 'allow' : 'ask', bash: { '*': cfg.allowShell ? 'allow' : 'ask', 'rm *': 'deny', 'git push *': 'deny' }, webfetch: 'ask' },
        }, null, 2) + '\n' },
        { path: 'install.md', content: `# Installing ${cfg.name} into OpenCode\n\n1. \`opencode auth login\` to set a model provider.\n2. \`cd\` here and run \`opencode\` — the TUI reads \`.opencode/opencode.json\`.\n3. Inside the TUI run \`/mcp\` to verify \`${cfg.name}\` is registered.\n` },
      ];

    case 'github-actions': {
      const slug = ghaSlug(cfg.name);
      const workflow = [
        `# GitHub Actions harness: ${yamlCommentSafe(cfg.name)}`,
        '# Generated by metaharness (host: github-actions, ADR-033).',
        `name: ${slug}`,
        '',
        'on:',
        '  workflow_dispatch: {}',
        '  issue_comment:',
        '    types: [created]',
        '',
        '# ADR-022 default-deny: contents:read only. Widen via the harness policy.',
        'permissions:',
        '  contents: read',
        '',
        'jobs:',
        `  ${slug}:`,
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        `      - uses: ./.github/actions/${slug}`,
        '        with:',
        '          task: ${{ github.event.comment.body || github.event_name }}',
        '        env:',
        // ADR-044/045: provider-agnostic (was ANTHROPIC-only).
        '          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}',
        '          OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}',
        '          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}',
        '',
      ].join('\n');
      const action = [
        `name: ${slug}`,
        `description: ${JSON.stringify(cfg.description ?? 'Autonomous agent harness')}`,
        'inputs:',
        '  task: { description: The task for the harness., required: true }',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - shell: bash',
        // `|` block literal, not a plain scalar: `#`/`:` are NOT
        // YAML-significant inside a block literal's body, so shellDq()'s
        // bash-level escaping is the only thing left to interpret this
        // line (by bash) — a plain `run: echo "..."` scalar would still let
        // a name containing ` #` truncate the line as a YAML comment, or
        // `: ` corrupt the mapping, before bash ever saw shellDq()'s output.
        '      run: |',
        `        echo "Running ${shellDq(cfg.name)} (non-interactive)…"`,
        '      env: { TASK: "${{ inputs.task }}" }',
        '',
      ].join('\n');
      return [
        { path: `.github/workflows/${slug}.yml`, content: workflow },
        { path: `.github/actions/${slug}/action.yml`, content: action },
        { path: 'install.md', content: `# Installing ${cfg.name} as a GitHub Actions harness\n\n1. Commit \`.github/workflows/${slug}.yml\` + \`.github/actions/${slug}/action.yml\`.\n2. Add your model-provider key as a repo secret — one of \`ANTHROPIC_API_KEY\`, \`OPENROUTER_API_KEY\`, or \`OPENAI_API_KEY\`.\n3. Trigger: Actions → ${slug} → Run workflow, or comment on an issue.\n` },
      ];
    }

    case 'prime-agent': {
      // ADR-247 — Prime Agent uses project skills, supports remote HTTP MCP,
      // and has no native sandbox. Runtime-specific files are emitted by
      // @metaharness/host-prime-agent; scaffold-time emits concise guidance.
      //
      // ADR-247 §2.2 fail-closed posture (dream-cycle 2026-11-04): the real
      // adapter never silently drops a non-empty deny-list — it emits
      // SANDBOX-REQUIRED.md and prepends a warning banner to the install
      // runbook (host-prime-agent/src/index.ts's sandboxRequiredMd/
      // sandboxBanner). This scaffold-time mirror had neither, regardless of
      // policy, reintroducing the exact bug class the real adapter was
      // hardened against. Kept in lockstep with the web-ui generator's copy
      // (ADR-027 parity) and dependency-free per this file's own header.
      const { deny } = policyLists(cfg);
      const sandboxBanner = deny.length > 0
        ? [
            '> **WARNING — SANDBOX REQUIRED.** This harness declares a deny-list that',
            '> Prime Agent cannot enforce natively. Run it only inside an external',
            '> sandbox (container / RVM per ADR-018). Denied capabilities:',
            ...deny.map((d) => `> - \`${d}\``),
            '> See `SANDBOX-REQUIRED.md` for details.',
            '',
          ]
        : [];
      const files: HostFile[] = [
        { path: 'install-prime-agent.md', content: [
          `# Install ${cfg.name} into Prime Agent`,
          '',
          ...sandboxBanner,
          'Prime Agent loads tools from project skills and supports remote HTTP MCP integrations; local stdio MCP is not currently wired.',
          '',
          cfg.mcp === 'off' ? 'MCP: off — nothing further.' : `MCP (${cfg.mcp}): remote HTTP servers are emitted as Python-backed integrations; local stdio servers are listed as unsupported.`,
          '',
          'Sandbox: Prime Agent is not sandboxed. Denied capabilities require an external sandbox (ADR-247).',
        ].join('\n') + '\n' },
        { path: '.prime/agent/skills/README.md', content: `# ${cfg.name} skills\n\nGenerated skill directories land here (one per tool).\n` },
      ];
      if (deny.length > 0) {
        files.push({ path: 'SANDBOX-REQUIRED.md', content: [
          '# SANDBOX REQUIRED',
          '',
          '> **WARNING: Prime Agent cannot enforce this harness\'s deny-list.**',
          '',
          'Prime Agent executes model-written Python at user permission level with',
          'no native allow/deny enforcement — its own security notes state that',
          'worker/kernel processes are not sandboxes. This harness declares the',
          'following denied capabilities, which **must** be enforced by an external',
          'sandbox (container, RVM per ADR-018, or equivalent) before running',
          'Prime Agent against untrusted input:',
          '',
          ...deny.map((d) => `- \`${d}\``),
          '',
          'Do not run this harness on Prime Agent outside such a sandbox.',
          '',
        ].join('\n') });
      }
      return files;
    }

    default:
      return [];
  }
}
