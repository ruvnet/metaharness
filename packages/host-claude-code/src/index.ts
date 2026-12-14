// SPDX-License-Identifier: MIT
//
// @metaharness/host-claude-code — Claude Code host adapter.
//
// Verified integration surface (from research, https://code.claude.com/docs):
//   - MCP servers register via `claude mcp add <name> -- <command>`
//   - 3 settings scopes:
//     - ~/.claude/settings.json           (user/global)
//     - .claude/settings.json             (project, committed)
//     - .claude/settings.local.json       (project, gitignored)
//   - Hooks via .claude/settings.json or plugin-supplied hooks/hooks.json
//   - 5 hook handler types: command | http | mcp_tool | prompt | agent
//   - Events (re-verified 2026-11-14, live docs fetch — 33 total, up from
//     an earlier 10-event research snapshot; see ADR-004's 2026-11-14
//     note): SessionStart, Setup, UserPromptSubmit, UserPromptExpansion,
//     PreToolUse, PermissionRequest, PermissionDenied, PostToolUse,
//     PostToolUseFailure, PostToolBatch, Notification, MessageDisplay,
//     SubagentStart, SubagentStop, TaskCreated, TaskCompleted, Stop,
//     StopFailure, TeammateIdle, InstructionsLoaded, ConfigChange,
//     CwdChanged, DirectoryAdded, FileChanged, WorktreeCreate,
//     WorktreeRemove, PreCompact, PostCompact, PreModelSwitch,
//     PostModelSwitch, Elicitation, ElicitationResult, SessionEnd
//   - Hooks emit JSON to stdout to influence the model:
//     hookSpecificOutput.permissionDecision: "deny|allow|ask|defer"
//     plus additionalContext, updatedInput
//   - Matchers use pseudo-DSL: e.g. "Bash(rm *)"
//   - Three-level shape: event -> matcher -> handler[]

import type { HostAdapter, HarnessSpec, AgentSpec } from '@metaharness/kernel';

export interface ClaudeCodeSettings {
  hooks?: Record<string, Array<{ matcher?: string; hooks: ClaudeHookHandler[] }>>;
  permissions?: { allow?: string[]; deny?: string[] };
  statusLine?: { type: 'command'; command: string };
  env?: Record<string, string>;
}

export type ClaudeHookHandler =
  | { type: 'command'; command: string; timeout?: number }
  | { type: 'http'; url: string; method?: 'POST' | 'GET' }
  | { type: 'mcp_tool'; server: string; tool: string }
  | { type: 'prompt'; text: string }
  | { type: 'agent'; agentType: string };

export const HOST_NAME = 'claude-code' as const;

/**
 * ADR-044: map a kernel HookSpec `handler` string onto one of Claude Code's 5
 * hook handler types. The kernel HookSpec carries only a `handler: string`, so
 * the type is encoded by a prefix convention (keeping the kernel contract
 * unchanged). Previously every handler was forced to `command`, dropping the
 * other 4 handler types Claude Code supports.
 *
 *   - `http://…` / `https://…`        → { type: 'http', url }
 *   - `mcp:<server>/<tool>`            → { type: 'mcp_tool', server, tool }
 *   - `prompt:<text>`                  → { type: 'prompt', text }
 *   - `agent:<agentType>`              → { type: 'agent', agentType }
 *   - anything else (a helper name)    → { type: 'command', command: node helper }
 */
export function hookHandlerFor(handler: string): ClaudeHookHandler {
  if (/^https?:\/\//i.test(handler)) {
    return { type: 'http', url: handler, method: 'POST' };
  }
  if (handler.startsWith('mcp:')) {
    const rest = handler.slice(4);
    const slash = rest.indexOf('/');
    const server = slash === -1 ? rest : rest.slice(0, slash);
    const tool = slash === -1 ? '' : rest.slice(slash + 1);
    return { type: 'mcp_tool', server, tool };
  }
  if (handler.startsWith('prompt:')) {
    return { type: 'prompt', text: handler.slice(7) };
  }
  if (handler.startsWith('agent:')) {
    return { type: 'agent', agentType: handler.slice(6) };
  }
  // The helper name is interpolated into a shell command line Claude Code
  // executes on every matching hook event, so it must be a plain file-name
  // token: no shell metacharacters (`;`, `$(...)`, backticks, spaces,
  // newlines) and no path separators / `..` that would run a script outside
  // .claude/helpers/. Fail closed rather than emit an injectable command.
  if (!HELPER_NAME.test(handler) || handler.includes('..')) {
    throw new Error(`Invalid hook helper name ${JSON.stringify(handler)}: expected [A-Za-z0-9_.-]+`);
  }
  return { type: 'command', command: `node .claude/helpers/${handler}.cjs` };
}

const HELPER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/**
 * File-name-safe form of an agent name for `.claude/agents/<name>.md`. The
 * raw name previously became a path segment verbatim, so `../../x` (or a
 * name containing `/` or `\\`) addressed a file outside `.claude/agents/`.
 * Ordinary names (`reviewer`, `code-review`) are unchanged.
 */
export function agentFileName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^\.+/, '_');
  return cleaned.length > 0 ? cleaned : 'agent';
}

/**
 * Generate Claude Code-shaped settings.json content for a harness.
 * ADR-044: hooks now map to all 5 handler types (was command-only); env is
 * passed through.
 */
export function settingsFor(spec: HarnessSpec): ClaudeCodeSettings {
  // Group by event, pushing one matcher-group per declared hook. A prior
  // `Object.fromEntries(spec.hooks.map(h => [h.event, [...]]))` keyed only
  // by `event`, so the 2nd+ hook declared for the SAME event (any matcher,
  // including an identical one) silently clobbered the 1st via
  // Object.fromEntries' last-pair-wins semantics — only the last-declared
  // hook per event ever reached settings.json. Claude Code's own schema
  // already supports multiple {matcher, hooks} groups per event (see the
  // file-header note) and runs every matching group in parallel on an
  // event (re-verified live, code.claude.com/docs/en/hooks, 2026-12-14),
  // so grouping instead of overwriting is sufficient — this does not need
  // to merge same-matcher groups into one `hooks[]`.
  // Known accepted edge case (disclosed, not guarded against): a
  // HarnessSpec with a LITERAL duplicate hook (same event+matcher+handler
  // declared twice) now runs that command twice, where the old (buggy)
  // code happened to collapse it to once as an accidental side effect of
  // its last-pair-wins bug — correct for a deliberate duplicate, not a
  // regression worth guarding against here.
  let hooks: Record<string, Array<{ matcher?: string; hooks: ClaudeHookHandler[] }>> | undefined;
  for (const h of spec.hooks ?? []) {
    hooks ??= {};
    (hooks[h.event] ??= []).push({ matcher: h.matcher ?? '*', hooks: [hookHandlerFor(h.handler)] });
  }
  return {
    hooks,
    permissions: spec.permissions,
    statusLine: spec.statusLine ? { type: 'command', command: spec.statusLine } : undefined,
  };
}

/**
 * ADR-044: emit CLAUDE.md from the harness system prompt + description.
 * Claude Code reads project instructions from CLAUDE.md; the adapter
 * previously dropped `spec.systemPrompt` entirely.
 */
export function claudeMd(spec: HarnessSpec): string {
  const lines: string[] = [`# ${spec.name}`, ''];
  if (spec.description) lines.push(spec.description, '');
  if (spec.systemPrompt) lines.push(spec.systemPrompt, '');
  if (spec.autonomous) {
    lines.push(
      '## Autonomous mode (ADR-246 §2.2)',
      '',
      'Claude Code has no native `goal`/`heartbeat`/`gateCommand`/`maxTurns` ' +
        'autonomous-loop surface. This harness spec declares an `autonomous` ' +
        'block that is **not projected** on this host (documented no-op — ' +
        'kernel-js `HarnessSpec.autonomous` must never be silently dropped).',
      '',
    );
  }
  return lines.join('\n');
}

/** YAML 1.1 core-schema bare scalars that a loader resolves to bool/null
 * instead of a string — a name literally `true`/`null`/`123` must not be
 * left bare (mirrors host-hermes's YAML_RESERVED_BARE). */
const YAML_RESERVED_BARE = /^(?:null|~|true|false|yes|no|on|off|[+-]?\d+(?:\.\d+)?)$/i;

/** Quote a scalar for single-line YAML double-quoted context. */
function yamlStr(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`;
}

/**
 * Emit a name as a bare YAML scalar when it's safe to do so, quoted
 * otherwise (ADR-046 bug class: an unescaped name is a YAML/shell injection
 * vector, not just cosmetic — mirrors host-hermes's `yamlKey`). Keeps
 * ordinary names ("reviewer", "code-review") readable and unquoted while
 * closing the injection gap for names with YAML-significant characters.
 */
function yamlKey(s: string): string {
  const isSafeIdentifier = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(s);
  return isSafeIdentifier && !YAML_RESERVED_BARE.test(s) ? s : yamlStr(s);
}

/** Quote one shell argument (single-quote, escaping embedded single quotes). */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Strip CR/LF from a string destined for a raw `#`-comment line. A comment
 * line has no quoting to escape *into*; a literal newline in the source
 * string is the only character that can break out of it and turn the
 * remainder into a live shell statement (mirrors host-rvm's `commentSafe`).
 */
function commentSafe(s: string): string {
  return s.replace(/[\r\n]+/g, ' ');
}

/**
 * ADR-044: render a Claude Code subagent definition for `.claude/agents/<name>.md`
 * (YAML frontmatter + markdown body). The adapter previously dropped
 * `spec.agents`. Frontmatter is sanitized so a prompt with quotes/newlines
 * cannot break the YAML document.
 */
export function agentMarkdown(a: AgentSpec): string {
  const desc = (a.systemPrompt ?? `Agent: ${a.name}`)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 200);
  return [
    '---',
    // ADR-046 bug class: `name` was interpolated bare — a name containing a
    // colon, quote, or newline could inject a second YAML key or break the
    // document. Same fix shape as #188 (hermes)/#212/#224/#246.
    `name: ${yamlKey(a.name)}`,
    `description: "${desc}"`,
    '---',
    '',
    a.systemPrompt ?? `You are the ${a.name} agent.`,
    '',
  ].join('\n');
}

/**
 * Build the `claude mcp add` command lines for the harness's MCP servers.
 * These run as post-install steps in the harness's own init script.
 * ADR-046 bug class: `s.name`/command args/`s.url` were interpolated into
 * a shell line unescaped — a name or arg containing shell metacharacters
 * (`;`, `$(...)`, backticks, spaces) could inject arbitrary commands into
 * the generated install-mcp.sh.
 *
 * Dream Cycle 2026-11-09: `s.env` (per-server env vars, e.g. API keys) was
 * read by every sibling host adapter (codex, copilot, opencode, openclaw,
 * hermes, prime-agent, github-actions) but silently dropped here, so a
 * spawned (stdio) MCP server that needs a credential via env lost it only
 * when projected to Claude Code. Fixed for the stdio/command form, where
 * `claude mcp add`'s real CLI (verified live, v2.1.319) honors `--env
 * KEY=VALUE` once the `--` separator stops its variadic consumption. The
 * `--transport http` form does NOT project `env` at all: verified live that
 * `claude mcp add --transport http` silently never stores an `env` key
 * regardless of flag placement (it only makes sense for a spawned process,
 * not a remote URL) — so rather than emit a flag the real CLI ignores, or
 * silently drop `s.env` with no trace (the exact ADR-046/2026-09-19 "no-op
 * must be disclosed" bug class), an http-transport server with a non-empty
 * `env` gets a disclosed-no-op comment line instead.
 */
export function mcpAddCommands(spec: HarnessSpec): string[] {
  return (spec.mcpServers ?? []).flatMap(s => {
    if (s.command) {
      const env = (s.env ?? []).flatMap(([k, v]) => ['--env', shellQuote(`${k}=${v}`)]);
      const envPart = env.length ? ` ${env.join(' ')}` : '';
      const cmd = s.command.map(shellQuote).join(' ');
      return [`claude mcp add ${shellQuote(s.name)}${envPart} -- ${cmd}`];
    }
    if (s.url) {
      const lines = [`claude mcp add --transport http ${shellQuote(s.name)} ${shellQuote(s.url)}`];
      if ((s.env ?? []).length > 0) {
        lines.push(`# (note: ${commentSafe(s.name)}'s env is not applied — claude mcp add --transport http does not support per-server env vars)`);
      }
      return lines;
    }
    return [`# (skipped: ${commentSafe(s.name)} has neither command nor url)`];
  });
}

export const adapter: HostAdapter = {
  name: HOST_NAME,
  generateConfig: (spec: HarnessSpec) => {
    const out: Record<string, string> = {
      '.claude/settings.json': JSON.stringify(settingsFor(spec), null, 2),
      'install-mcp.sh': mcpAddCommands(spec).join('\n') + '\n',
    };
    // ADR-044: emit CLAUDE.md (system prompt) + one subagent file per agent.
    if (spec.systemPrompt || spec.description) out['CLAUDE.md'] = claudeMd(spec);
    for (const a of spec.agents ?? []) {
      out[`.claude/agents/${agentFileName(a.name)}.md`] = agentMarkdown(a);
    }
    return out;
  },
};

export default adapter;
