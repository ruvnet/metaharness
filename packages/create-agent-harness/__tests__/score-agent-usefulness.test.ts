// SPDX-License-Identifier: MIT
// Dream Cycle 2026-11-30 (generator-genome). `scoreAgentUsefulness`'s `countDir()`
// (score.ts) counted raw top-level directory ENTRIES in src/agents/, .claude/skills/,
// and .claude/commands/ — the same empty-directory-entry gap `hasAnyFile` closed for
// `scoreTestCoverage` on 2026-10-25 (#450/#451), but never ported here. An empty
// `mkdir -p src/agents/a src/agents/b` (zero files anywhere) still counted as "2
// agents" and earned Math.min(40, 2*10)=20 Agent-usefulness points on every repo
// scored, regardless of whether any agent/skill/command actually exists.

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildScorecard } from '../src/score.js';

const dirs: string[] = [];
function fixture(): string {
  const d = mkdtempSync(join(tmpdir(), 'score-agent-usefulness-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function agentUsefulnessDim(dir: string) {
  return buildScorecard(dir).dimensions.find((d) => d.name === 'Agent usefulness')!;
}

describe('scoreAgentUsefulness — empty agent/skill/command directories', () => {
  it('empty src/agents/ subdirectories (mkdir only, no files inside) earn no credit', () => {
    const dir = fixture();
    mkdirSync(join(dir, 'src', 'agents', 'a'), { recursive: true });
    mkdirSync(join(dir, 'src', 'agents', 'b'), { recursive: true });
    const dim = agentUsefulnessDim(dir);
    expect(dim.score).toBe(0);
    expect(dim.signals).toContain('no agents / skills / commands found');
  });

  it('a flat file per agent still counts one point per real agent (no regression)', () => {
    const dir = fixture();
    mkdirSync(join(dir, 'src', 'agents'), { recursive: true });
    writeFileSync(join(dir, 'src', 'agents', 'reviewer.ts'), '// reviewer', 'utf-8');
    writeFileSync(join(dir, 'src', 'agents', 'tester.ts'), '// tester', 'utf-8');
    const dim = agentUsefulnessDim(dir);
    expect(dim.signals).toContain('2 agent(s) in src/agents/');
    expect(dim.score).toBe(20); // min(40, 2*10)
  });

  it('an agent organized as a subdirectory of several files still counts as ONE agent, not one per file', () => {
    const dir = fixture();
    mkdirSync(join(dir, 'src', 'agents', 'reviewer'), { recursive: true });
    writeFileSync(join(dir, 'src', 'agents', 'reviewer', 'index.ts'), '// index', 'utf-8');
    writeFileSync(join(dir, 'src', 'agents', 'reviewer', 'helper.ts'), '// helper', 'utf-8');
    const dim = agentUsefulnessDim(dir);
    expect(dim.signals).toContain('1 agent(s) in src/agents/');
    expect(dim.score).toBe(10); // min(40, 1*10)
  });

  it('a .claude/skills/ entry with only a dotfile inside (e.g. .gitkeep) does not count', () => {
    const dir = fixture();
    mkdirSync(join(dir, '.claude', 'skills', 'empty-skill'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', 'empty-skill', '.gitkeep'), '', 'utf-8');
    const dim = agentUsefulnessDim(dir);
    expect(dim.score).toBe(0);
  });

  it('a real .claude/commands/ file still earns full credit (no regression)', () => {
    const dir = fixture();
    mkdirSync(join(dir, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'commands', 'deploy.md'), '# deploy', 'utf-8');
    const dim = agentUsefulnessDim(dir);
    expect(dim.signals).toContain('1 command(s) in .claude/commands/');
    expect(dim.score).toBe(15); // min(30, 1*15)
  });

  it('a mix of one empty and one real agent directory counts only the real one', () => {
    const dir = fixture();
    mkdirSync(join(dir, 'src', 'agents', 'empty-one'), { recursive: true });
    mkdirSync(join(dir, 'src', 'agents', 'real-one'), { recursive: true });
    writeFileSync(join(dir, 'src', 'agents', 'real-one', 'index.ts'), '// real', 'utf-8');
    const dim = agentUsefulnessDim(dir);
    expect(dim.signals).toContain('1 agent(s) in src/agents/');
    expect(dim.score).toBe(10);
  });
});
