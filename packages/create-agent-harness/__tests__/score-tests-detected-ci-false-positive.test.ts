// SPDX-License-Identifier: MIT
// Dream Cycle 2026-12-30 (generator-genome). `badges.testsDetected` (score.ts)
// was derived as `testCoverage.score > 0` — but `scoreTestCoverage` awards 25
// of its 100 points for `.github/workflows` presence ALONE, with no real
// test-file or authored-test-script evidence. A repo with a lint/release-only
// CI workflow and zero tests anywhere therefore showed "Tests Detected: Yes"
// — the same "manifest/signal implies tests" false-positive class this
// package has already closed in 4 sibling scorers (genome-scorers.ts's
// scoreTestConfidence #229 2026-08-25 and scorePublishReadiness #451
// 2026-10-30; this file's own scoreTestCoverage "test directory present"
// signal #435 2026-10-25; repo-scorecard.ts #489 2026-11-10) — left open here
// in the downstream badge derivation none of those fixes touched.

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildScorecard } from '../src/score.js';

const dirs: string[] = [];
function fixture(): string {
  const d = mkdtempSync(join(tmpdir(), 'score-tests-detected-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('badges.testsDetected — CI-workflow-alone false positive', () => {
  it('a lint/release-only CI workflow with zero test files reports testsDetected: false', () => {
    const dir = fixture();
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      join(dir, '.github', 'workflows', 'lint.yml'),
      'name: lint\non: push\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo lint-only\n',
      'utf-8',
    );
    const sc = buildScorecard(dir);
    // the dimension still earns its CI-presence credit (no regression to the
    // numeric composite) ...
    const testCoverage = sc.dimensions.find((d) => d.name === 'Test coverage')!;
    expect(testCoverage.score).toBe(25);
    // ... but the user-facing badge must not claim tests exist.
    expect(sc.badges.testsDetected).toBe(false);
  });

  it('a real tests/ directory still reports testsDetected: true (no regression)', () => {
    const dir = fixture();
    mkdirSync(join(dir, 'tests'));
    writeFileSync(join(dir, 'tests', 'smoke.test.ts'), '// smoke', 'utf-8');
    const sc = buildScorecard(dir);
    expect(sc.badges.testsDetected).toBe(true);
  });

  it('an authored npm test script with no test directory still reports testsDetected: true', () => {
    const dir = fixture();
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { test: 'vitest run' } }),
      'utf-8',
    );
    const sc = buildScorecard(dir);
    expect(sc.badges.testsDetected).toBe(true);
  });

  it('nothing present at all reports testsDetected: false', () => {
    const dir = fixture();
    const sc = buildScorecard(dir);
    expect(sc.badges.testsDetected).toBe(false);
  });
});
