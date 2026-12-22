// SPDX-License-Identifier: MIT
//
// First dedicated suite for `harness genome`'s `buildGenomeReport()` — the
// 6-field scorecard + ready/needs-work/blocked verdict/exitCode that
// previously had zero direct test coverage (genome-scorers.test.ts covers
// the pure scorer functions genome.ts composes, not the composition itself).
//
// Dream Cycle 2026-12-05 (generator-genome): `buildGenomeReport`'s `risk`
// composite weights `scoreMcpRisk().numeric` at only 0.3, so its worst
// reachable value ('remote', 0.6 — real for the `mcp-server-harness`
// archetype) contributes at most 0.18 to `risk`, structurally below the 0.35
// 'ready' cutoff. A repo with solid build/test/CI signals and a fully-exposed
// remote MCP surface therefore verdicted 'ready' (exit 0) pre-fix — the same
// composite-masks-an-unsafe-signal bug `score.ts`'s `buildScorecard` was
// hard-capped for on 2026-09-20 (#336/#337), never fixed in this sibling
// command. See genome.ts's "Verdict + exit code" doc comment for detail.

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGenomeReport } from '../src/genome.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

/** A real, on-disk MCP-server-shaped repo: solid build/test/CI, remote MCP surface. */
async function makeMcpServerRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'genome-mcp-remote-'));
  tempDirs.push(dir);
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'acme-mcp-server',
      scripts: { build: 'tsc', test: 'vitest run' },
      dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' },
    }),
    'utf-8',
  );
  await writeFile(
    join(dir, 'README.md'),
    '# acme-mcp-server\n\nAn MCP server exposing stdio/streamable-http tools, resources, and prompts over JSON-RPC.\n',
    'utf-8',
  );
  await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { acme: { command: 'node', args: ['dist/server.js'] } } }), 'utf-8');
  await mkdir(join(dir, 'tests'), { recursive: true });
  await writeFile(join(dir, 'tests', 'server.test.ts'), "import { it } from 'vitest';\nit('works', () => {});\n", 'utf-8');
  await mkdir(join(dir, '.github', 'workflows'), { recursive: true });
  await writeFile(join(dir, '.github', 'workflows', 'ci.yml'), 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n', 'utf-8');
  return dir;
}

/** A plain, no-MCP TypeScript repo with identical build/test/CI quality. */
async function makePlainRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'genome-plain-'));
  tempDirs.push(dir);
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'acme-lib', scripts: { build: 'tsc', test: 'vitest run' } }),
    'utf-8',
  );
  await writeFile(join(dir, 'README.md'), '# acme-lib\n\nA small TypeScript utility library.\n', 'utf-8');
  await mkdir(join(dir, 'tests'), { recursive: true });
  await writeFile(join(dir, 'tests', 'lib.test.ts'), "import { it } from 'vitest';\nit('works', () => {});\n", 'utf-8');
  await mkdir(join(dir, '.github', 'workflows'), { recursive: true });
  await writeFile(join(dir, '.github', 'workflows', 'ci.yml'), 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n', 'utf-8');
  return dir;
}

describe('buildGenomeReport — MCP-risk verdict escalation (#337-class masking)', () => {
  it('BUG REPRO: a remote-MCP-surface repo with solid build/test/CI no longer verdicts ready/exit-0', async () => {
    const dir = await makeMcpServerRepo();
    const report = buildGenomeReport(dir, '2026-12-05T00:00:00.000Z');

    // Ground truth: this fixture really does resolve to the riskiest reachable
    // MCP surface, and the composite risk alone was never going to cross 0.35.
    expect(report.genome.mcp_surface).toBe('remote');
    expect(report.genome.risk_score).toBeLessThan(0.35);
    expect(report.genome.publish_readiness).toBeGreaterThanOrEqual(0.75);

    // The fix: 'remote' MCP surface must cap the verdict below 'ready',
    // regardless of how favorable the rest of the composite is.
    expect(report.verdict).not.toBe('ready');
    expect(report.exitCode).not.toBe(0);
    expect(report.verdict).toBe('needs-work');
    expect(report.exitCode).toBe(1);
  });

  it('an otherwise-identical repo on the safe (local_default_deny) MCP surface is unaffected (still ready/exit-0)', async () => {
    const dir = await makePlainRepo();
    const report = buildGenomeReport(dir, '2026-12-05T00:00:00.000Z');

    // Every archetype recommends mcp:'local' or mcp:'remote' — never 'off'
    // (a separate, disclosed-not-fixed dead-code gap, see tonight's gist) —
    // so the non-MCP control case is 'local_default_deny' (numeric 0.15,
    // below the escalation cap), not literally 'off'.
    expect(report.genome.mcp_surface).toBe('local_default_deny');
    expect(report.verdict).toBe('ready');
    expect(report.exitCode).toBe(0);
  });

  it('a remote-MCP repo that is otherwise weak still reports blocked, not needs-work (cap never softens a worse verdict)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'genome-mcp-remote-weak-'));
    tempDirs.push(dir);
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'acme-mcp-weak', dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' } }),
      'utf-8',
    );
    await writeFile(join(dir, 'README.md'), '# acme-mcp-weak\n\nAn MCP server, no tests, no CI, no build.\n', 'utf-8');
    await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {} }), 'utf-8');

    const report = buildGenomeReport(dir, '2026-12-05T00:00:00.000Z');
    expect(report.genome.mcp_surface).toBe('remote');
    // publish_readiness is low here (no build/test/CI credit), so risk_score
    // crosses the 0.7 'blocked' threshold on its own merits — the new cap
    // must not downgrade that to the milder 'needs-work'.
    expect(report.genome.risk_score).toBeGreaterThanOrEqual(0.7);
    expect(report.verdict).toBe('blocked');
    expect(report.exitCode).toBe(2);
  });
});
