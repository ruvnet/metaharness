// SPDX-License-Identifier: MIT
//
// `harness mcp-scan [path]` — a security scanner for a scaffolded harness's MCP
// surface. "npm audit for agent tools" (ADR-022): it reads the harness's MCP
// policy + host configs + package manifest and flags the patterns that make MCP
// servers risky — broad shell/network/file-write grants, missing timeouts,
// missing audit log, wildcard tool permissions, unpinned deps, and secret-read
// exposure.
//
// Pure + dependency-light on purpose: `scanMcp()` takes a directory and returns
// structured findings, so it is unit-testable without the kernel and reusable
// from CI. The CLI wrapper just formats + sets the exit code.

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type Severity = 'high' | 'medium' | 'low' | 'info';

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  detail: string;
}

export interface ScanReport {
  dir: string;
  mcpEnabled: boolean;
  findings: Finding[];
  /** Highest severity present, or 'info' when clean. */
  worst: Severity;
}

const SEV_ORDER: Severity[] = ['info', 'low', 'medium', 'high'];

function readJson(path: string): unknown | undefined {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Scan a harness directory for MCP security issues. Never executes anything —
 * static inspection of policy + config + manifest files only.
 */
export function scanMcp(dir: string): ScanReport {
  const root = resolve(dir);
  const findings: Finding[] = [];
  const add = (f: Finding) => findings.push(f);

  const policy = readJson(join(root, '.harness', 'mcp-policy.json')) as Record<string, unknown> | undefined;
  const settings = readJson(join(root, '.claude', 'settings.json')) as
    | { permissions?: { allow?: string[]; deny?: string[] }; mcpServers?: Record<string, unknown> }
    | undefined;
  const mcpJson = readJson(join(root, '.mcp.json'));
  const pkg = readJson(join(root, 'package.json')) as
    | { dependencies?: Record<string, string> }
    | undefined;

  // Three independent, valid ways a harness can register MCP: a policy file,
  // a top-level .mcp.json, or .claude/settings.json's mcpServers key. All
  // three must be checked here — this is the one place downstream callers
  // (e.g. threat-model.ts's mcpInUse) rely on as the authoritative answer.
  //
  // Deterministic precedence when more than one surface is present at once
  // (duplicate/conflicting registration): there is none, by design — the
  // three are OR'd for `mcpEnabled`, and every check below is additive and
  // keyed to its own source file, not to "is MCP in use" generally. A
  // compliant `.harness/mcp-policy.json` does not suppress a risky
  // `.claude/settings.json` permission (or vice versa): each surface's
  // findings surface independently and are never merged, deduped, or
  // shadowed by another surface's presence. See mcp-scan.test.ts's
  // "duplicate/conflicting registration" case.
  const mcpEnabled =
    !!policy || !!mcpJson || !!(settings && settings.mcpServers && Object.keys(settings.mcpServers).length > 0);

  if (!mcpEnabled) {
    add({ id: 'mcp-disabled', severity: 'info', title: 'No MCP surface', detail: 'No MCP policy or server registered — nothing to scan.' });
    return { dir: root, mcpEnabled: false, findings, worst: worstOf(findings) };
  }

  // --- policy checks -------------------------------------------------------
  if (!policy) {
    add({ id: 'no-policy', severity: 'high', title: 'MCP server with no policy', detail: 'An MCP server is registered but .harness/mcp-policy.json is missing — execution is ungoverned.' });
  } else {
    if (policy.defaultDeny !== true) {
      add({ id: 'no-default-deny', severity: 'high', title: 'Policy is not default-deny', detail: 'defaultDeny should be true so ungranted capabilities are refused, not silently allowed.' });
    }
    if (policy.allowShell === true) {
      add({ id: 'allow-shell', severity: 'high', title: 'Shell access granted', detail: 'allowShell=true lets tools run arbitrary commands. Gate behind approval or disable.' });
    }
    if (policy.allowNetwork === true) {
      add({ id: 'allow-network', severity: 'medium', title: 'Network access granted', detail: 'allowNetwork=true widens the exfiltration surface. Scope to specific hosts if possible.' });
    }
    if (policy.allowFileWrite === true) {
      add({ id: 'allow-file-write', severity: 'medium', title: 'File-write access granted', detail: 'allowFileWrite=true lets tools modify the filesystem. Confirm this is intended.' });
    }
    if (policy.requireApprovalForDangerous !== true) {
      add({ id: 'no-approval-gate', severity: 'medium', title: 'No approval gate for dangerous tools', detail: 'requireApprovalForDangerous should be true so dangerous tools need explicit consent.' });
    }
    if (policy.auditLog !== true) {
      add({ id: 'no-audit-log', severity: 'medium', title: 'Audit log disabled', detail: 'auditLog=false means tool calls are not recorded — required for enterprise trust.' });
    }
    const timeout = Number(policy.toolTimeoutMs ?? 0);
    if (!timeout || timeout <= 0) {
      add({ id: 'no-timeout', severity: 'medium', title: 'No tool timeout', detail: 'toolTimeoutMs must be a positive number so a hung tool cannot stall the agent.' });
    }
    const maxCalls = Number(policy.maxToolCallsPerTurn ?? 0);
    if (!maxCalls || maxCalls <= 0) {
      add({ id: 'no-call-budget', severity: 'low', title: 'No per-turn tool-call budget', detail: 'maxToolCallsPerTurn bounds runaway loops; set a positive limit.' });
    }
  }

  // --- host permission checks ---------------------------------------------
  const allow = settings?.permissions?.allow ?? [];
  const deny = settings?.permissions?.deny ?? [];
  for (const a of allow) {
    if (a === '*' || a === 'mcp__*' || a === 'mcp__*__*') {
      add({ id: 'wildcard-tool-perm', severity: 'high', title: `Over-broad tool permission: ${a}`, detail: 'Wildcard MCP permissions grant every tool on every server. Scope to mcp__<server>__*.' });
    }
    if (a === 'Bash' || a === 'Bash(*)') {
      // Fully unscoped — no command restriction at all, strictly more dangerous than the interpreter
      // list below. No current generator wires exactly this string into .claude/settings.json (the
      // web-ui's claudeSettings() hardcodes a scoped Bash(npx <name>*), and host-config.ts's own
      // 'Bash(*)' push only reaches non-claude-code config shapes mcp-scan doesn't read) — this is
      // defense-in-depth against the config shape itself, not a report of a live generator bug.
      add({ id: 'unrestricted-bash-allow', severity: 'high', title: `Unrestricted shell allow-rule: ${a}`, detail: 'This allow-rule places no restriction on which commands Bash may run — equivalent to allowShell=true regardless of what .harness/mcp-policy.json says. Scope to specific commands.' });
    } else if (/^Bash\((rm|curl|wget|sudo|chmod|ssh|python3?|node|ruby|perl|bash|sh)\b/i.test(a) && !a.includes('status') && !a.includes('--dry-run')) {
      // python/node/ruby/perl/bash/sh are arbitrary-code-execution interpreters, not narrow file
      // operations like rm/curl — an unscoped allow-rule for one is a live gap today: the vertical:ai
      // template's .claude/settings.json.tmpl ships 'Bash(python *)' in its allow list as shown by a
      // real `metaharness --template vertical:ai` scaffold, and it was previously unflagged by any
      // check in this loop (not the exact-wildcard check above, not this regex before this fix).
      add({ id: 'risky-bash-allow', severity: 'medium', title: `Risky shell allow-rule: ${a}`, detail: 'Allowing rm/curl/wget/sudo/ssh, or an unscoped script interpreter, broadly is dangerous; narrow the glob.' });
    }
  }
  const guardsEnv = envSecretGuarded(deny);
  if (!guardsEnv) {
    add({ id: 'no-secret-guard', severity: 'medium', title: 'Secrets not denied', detail: 'permissions.deny should block Read(./.env*) so tools cannot read credentials.' });
  }

  // "Lethal trifecta" shape (Willison 2025; ThoughtWorks Technology Radar's
  // "Toxic Flow Analysis for AI" moved to Trial, Nov 2026 edition): private-
  // data access plus an external-communication channel together make
  // exfiltration a realistic path, not just two independent theoreticals.
  // allow-network and no-secret-guard are each scored medium above in
  // isolation; this scanner had no way to say the pair is materially worse
  // than either alone. Deliberately conservative — it checks only the two
  // legs scanMcp can see statically (data access, exfiltration channel).
  // The model's third leg ("exposure to untrusted content") is not
  // independently re-verified: any MCP-enabled harness is already
  // structurally exposed to untrusted tool output, so it is not gated here.
  if (policy?.allowNetwork === true && !guardsEnv) {
    add({
      id: 'exfiltration-path-risk',
      severity: 'high',
      title: 'Network access + unguarded secrets: an exfiltration path exists',
      detail: 'allowNetwork=true and no .env-read guard together let a compromised or malicious tool call read a secret and send it out over the network. Each flag alone is scored medium; the combination is the "lethal trifecta" shape and is scored HIGH.',
    });
  }

  // --- dependency pinning --------------------------------------------------
  const deps = pkg?.dependencies ?? {};
  const unpinned = Object.entries(deps).filter(([, v]) => /^[\^~]/.test(v) || v === 'latest' || v.includes('*'));
  if (unpinned.length > 0) {
    add({
      id: 'unpinned-deps',
      severity: 'low',
      title: `${unpinned.length} unpinned dependency range(s)`,
      detail: `Floating ranges weaken supply-chain reproducibility: ${unpinned.map(([k]) => k).join(', ')}.`,
    });
  }

  if (findings.length === 0) {
    add({ id: 'clean', severity: 'info', title: 'No MCP security issues found', detail: 'Policy is default-deny with safe capability grants and an audit log.' });
  }

  return { dir: root, mcpEnabled: true, findings, worst: worstOf(findings) };
}

// A deny rule guards the real secrets file only if it actually covers the
// bare root `.env` — not merely if some deny entry contains
// the substring ".env" anywhere. `Read(./.env.example)` denies only the
// harmless, commonly-committed template file; it does nothing to block the
// real `.env`/`.env.local` a tool could still read via a broad `Read(*)`
// grant. The unanchored `/\.env/` substring test used to treat any such
// entry as sufficient, producing a false "guarded" verdict.
//
// Deliberately conservative on the other side too: a deny rule scoped to
// exactly one suffixed variant (e.g. `Read(./.env.local)` alone, with no
// rule covering the bare `.env`) does NOT count as guarded either. This scanner has no
// way to know which `.env*` variant a given harness actually keeps secrets
// in, so a narrower, unverifiable guard is treated the same as no guard —
// matching this checker's existing bias elsewhere (e.g. `no-audit-log`,
// `no-call-budget`) toward flagging an unproven-safe posture rather than
// assuming the best case.
//
// Evaluated as a rule, not as a substring (a boundary-anchored regex still
// accepted `Read(./sub/.env)`, `Read(./.env/**)`, `Edit(./.env)`,
// `Bash(cat ./.env)` and a `Read(./.env.*)`-only list — none of which stops a
// read of the root `.env`):
//   * Only `Read` rules count (plus a bare path or a bare `Read`, which denies
//     every read). Claude Code applies Read deny rules to its file-reading
//     tools; Edit/Write/Bash/WebFetch deny rules do not stop a Read of `.env`.
//   * The rule's specifier is a gitignore-style glob, matched against `.env`
//     after stripping a leading `./` (or one project-relative `/`). `.env`,
//     `**/.env`, `.env*`, `*` and `**` match; `.env.*` does NOT (the glob
//     requires a dot after "env"), nor do `.env.example`, `secrets.env`,
//     `.envrc`, `sub/.env` or `.env/**`.
// The generator always emits `Read(./.env)` next to `Read(./.env.*)`, so
// requiring coverage of the bare file changes no generated harness's verdict.
// Case-sensitive and whitespace-tolerant inside the parentheses; an
// unrecognised rule shape counts as no guard (fail toward flagging).
const READ_RULE_RE = /^\s*(?:(Read)\s*(?:\((.*)\))?|([^()]*))\s*$/s;

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** True if this single `permissions.deny` rule would block reading the root `.env`. */
export function denyRuleBlocksEnvRead(rule: unknown): boolean {
  if (typeof rule !== 'string') return false;
  const m = READ_RULE_RE.exec(rule);
  if (!m) return false;
  const [, readTool, readSpec, barePath] = m;
  if (readTool && readSpec === undefined) return true; // bare `Read` denies all reads
  let path = (readTool ? readSpec : barePath ?? '').trim();
  if (!path) return false;
  if (path.startsWith('./')) path = path.slice(2);
  else if (path.startsWith('/') && !path.startsWith('//')) path = path.slice(1);
  return globToRegExp(path).test('.env');
}

/** True if `deny` contains a rule that would actually block reading `.env`. */
export function envSecretGuarded(deny: unknown): boolean {
  return Array.isArray(deny) && deny.some(denyRuleBlocksEnvRead);
}

function worstOf(findings: Finding[]): Severity {
  let worst: Severity = 'info';
  for (const f of findings) {
    if (SEV_ORDER.indexOf(f.severity) > SEV_ORDER.indexOf(worst)) worst = f.severity;
  }
  return worst;
}

/** CLI wrapper. Exit code 1 if any HIGH finding, else 0. */
export function mcpScanCmd(args: string[]): { code: number; lines: string[] } {
  // Honor --json (issue #16): emit the structured report so downstream code can
  // read report.findings[] instead of parsing text. Flags are ignored when
  // resolving the scan path, so `mcp-scan --json` (no path) defaults to cwd.
  const json = args.includes('--json');
  const dir = args.find((a) => !a.startsWith('-')) ?? process.cwd();
  const report = scanMcp(dir);
  const highsCount = report.findings.filter((f) => f.severity === 'high').length;
  if (json) {
    return { code: highsCount > 0 ? 1 : 0, lines: [JSON.stringify(report, null, 2)] };
  }
  const lines: string[] = [`harness mcp-scan — ${report.dir}`, ''];
  if (!report.mcpEnabled) {
    lines.push('MCP: not enabled (no policy or server). Nothing to scan.');
    return { code: 0, lines };
  }
  const order: Severity[] = ['high', 'medium', 'low', 'info'];
  const tag: Record<Severity, string> = { high: 'HIGH', medium: 'MED ', low: 'LOW ', info: 'INFO' };
  for (const sev of order) {
    for (const f of report.findings.filter((x) => x.severity === sev)) {
      lines.push(`  [${tag[sev]}] ${f.title}`);
      lines.push(`         ${f.detail}`);
    }
  }
  const highs = report.findings.filter((f) => f.severity === 'high').length;
  lines.push('', `Result: ${report.worst.toUpperCase()} (${report.findings.length} finding${report.findings.length === 1 ? '' : 's'}, ${highs} high)`);
  return { code: highs > 0 ? 1 : 0, lines };
}
