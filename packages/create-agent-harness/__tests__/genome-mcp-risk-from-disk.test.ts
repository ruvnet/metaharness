// SPDX-License-Identifier: MIT
//
// Regression tests for `harness genome` — the MCP-risk model
// (`buildGenomeReport`/`scoreMcpRisk`) scored only the hypothetical
// `plan.policy` it was about to RECOMMEND, never a real, already-existing
// `.claude/settings.json` on disk. `scanMcp()` (shared with `score.ts` and
// `threat-model.ts`) already detects a live wildcard tool grant or an
// unrestricted shell allow-rule there, and `score.ts::scoreMcpSafety` was
// already fixed to escalate on it (#501/#502, 2026-11-13) — `harness
// genome` never got the same treatment. Dream Cycle 2026-12-10.

import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGenomeReport, formatGenomeReport } from '../src/genome.js';

async function makeRepo(opts: { allow?: string[] } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'genome-mcp-risk-'));
  // A repo with solid build/test/CI signals so publish_readiness/risk_score
  // aren't dominated by other dimensions — isolates the MCP-risk term.
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'x', version: '1.0.0', scripts: { build: 'tsc', test: 'vitest run' } }),
    'utf-8',
  );
  await mkdir(join(dir, '__tests__'), { recursive: true });
  await writeFile(join(dir, '__tests__', 'x.test.ts'), 'test("x", () => {});', 'utf-8');
  await mkdir(join(dir, '.github', 'workflows'), { recursive: true });
  await writeFile(join(dir, '.github', 'workflows', 'ci.yml'), 'name: ci', 'utf-8');
  if (opts.allow) {
    // scanMcp()'s host-permission checks are gated behind `mcpEnabled` (a
    // policy file, .mcp.json, or settings.json's mcpServers) — matching the
    // real-world case this candidate targets: a repo that ALREADY uses MCP
    // (e.g. already has a .mcp.json from a prior scaffold or manual setup)
    // and ALSO has a risky .claude/settings.json grant. Mirrors the fixture
    // shape score.ts's own score-mcp-risk-grade-cap.test.ts uses for the
    // identical escalation (#501/#502).
    await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { bot: { command: 'npx', args: ['x'] } } }), 'utf-8');
    await mkdir(join(dir, '.claude'), { recursive: true });
    await writeFile(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { allow: opts.allow, deny: ['Read(./.env)'] } }),
      'utf-8',
    );
  }
  return dir;
}

describe('buildGenomeReport — MCP risk escalates on a real on-disk settings.json grant', () => {
  it('negative control: a repo with no .claude/settings.json at all stays local_default_deny/off', async () => {
    const dir = await makeRepo();
    const report = buildGenomeReport(dir);
    expect(['off', 'local_default_deny']).toContain(report.genome.mcp_surface);
  });

  it('escalates mcp_surface to local_permissive when .claude/settings.json grants a wildcard tool permission', async () => {
    const dir = await makeRepo({ allow: ['mcp__*__*'] });
    const report = buildGenomeReport(dir);
    expect(report.genome.mcp_surface).toBe('local_permissive');
    expect(report.genome.risk_score).toBeGreaterThanOrEqual(0.3 * 0.45);
    // NOT asserted (disclosed, not fixed tonight): `verdict` itself can still
    // reach 'ready' here — `risk_score`'s blend gives MCP only a 0.3 weight,
    // so a strong publish/test score can keep overall risk under the 0.35
    // 'ready' cutoff even at mcp_surface: 'local_permissive'. This is the
    // exact masking shape already identified (for the hypothetical-plan
    // case) by the still-open PR #560 ("genome.ts verdict masks
    // worst-reachable MCP risk") — out of scope here to avoid duplicating
    // that open PR's fix; this candidate's job is only to make risk_score
    // and mcp_surface correctly reflect REAL on-disk risk, so #560's cap
    // (once merged) will apply to this escalated value for free.
  });

  it('escalates on an unrestricted Bash(*) allow-rule the same way as a wildcard tool permission', async () => {
    const dir = await makeRepo({ allow: ['Bash(*)'] });
    const report = buildGenomeReport(dir);
    expect(report.genome.mcp_surface).toBe('local_permissive');
  });

  it('a medium-severity risky-bash-allow rule raises numeric risk without forcing local_permissive', async () => {
    const dir = await makeRepo({ allow: ['Bash(python *)'] });
    const report = buildGenomeReport(dir);
    expect(report.genome.risk_score).toBeGreaterThanOrEqual(0.3 * 0.3);
    expect(report.genome.mcp_surface).not.toBe('local_permissive');
  });

  it('a narrowly-scoped allow-rule does not escalate (no false positive)', async () => {
    const dir = await makeRepo({ allow: ['Bash(git status)'] });
    const report = buildGenomeReport(dir);
    expect(['off', 'local_default_deny']).toContain(report.genome.mcp_surface);
  });

  it('escalate-never-downgrade: a plan already recommending remote MCP keeps its "remote" label and 0.6 numeric, even with a disk wildcard grant', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'genome-mcp-risk-remote-'));
    // Crafted to make analyze-repo.ts's archetype matcher pick the
    // 'mcp-server-harness' archetype (plan.mcp === 'remote', numeric 0.6)
    // — the highest tier in scoreMcpRisk's own scale, strictly above
    // 'local_permissive' (0.45). A naive escalation that unconditionally
    // sets `surface: 'local_permissive'` on any disk wildcard finding would
    // relabel this DOWN from 'remote' to 'local_permissive' — exactly the
    // downgrade this fix must never do.
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' } }),
      'utf-8',
    );
    await writeFile(
      join(dir, 'README.md'),
      'An MCP server exposing tools via the protocol, stdio transport, resources and prompts. json rpc streamable http.',
      'utf-8',
    );
    await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { bot: { command: 'npx' } } }), 'utf-8');
    await mkdir(join(dir, '.claude'), { recursive: true });
    await writeFile(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { allow: ['mcp__*__*'], deny: ['Read(./.env)'] } }),
      'utf-8',
    );
    const report = buildGenomeReport(dir);
    expect(report.plan.mcp).toBe('remote');
    expect(report.genome.mcp_surface).toBe('remote');
    expect(report.genome.risk_score).toBeGreaterThanOrEqual(0.3 * 0.6);
  });

  it('text report (formatGenomeReport) agrees with the machine-readable numeric risk — no drift between the two', async () => {
    const dir = await makeRepo({ allow: ['mcp__*__*'] });
    const report = buildGenomeReport(dir);
    const text = formatGenomeReport(report).join('\n');
    // mcp_surface local_permissive => numeric floor 0.45 => "45%" is reachable;
    // the bug this guards against is the text line silently showing the
    // UN-escalated (lower) number computed by a second, bare scoreMcpRisk call.
    expect(text).toMatch(/numeric risk:\s+45%/);
  });
});
