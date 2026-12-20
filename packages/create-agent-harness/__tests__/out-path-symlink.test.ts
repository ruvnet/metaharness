// SPDX-License-Identifier: MIT
//
// Dream Cycle 2026-12-20 (generator-genome). CWE-59 "Improper Link Resolution
// Before File Access": `harness genome --out`, `harness score --out`,
// `harness threat-model --out`, `harness sbom --out=`, and the default
// (flag-less) `harness oia-manifest` write via a plain `writeFileSync`/
// `writeFile` with no `lstat`/symlink check — unlike `harness analyze-repo`,
// which has always guarded its own `--out-dir` writes (see analyze-repo.ts's
// `unsafeOutPathError`, originally an inline check at the analyzeRepoCmd call
// site). An attacker-controlled analyzed repo (e.g. a fresh clone or a
// checked-out PR branch) can plant a symlink at a path the operator later
// passes as `--out` (genome/score/threat-model/sbom), or — for oia-manifest,
// which takes no `--out` flag at all — plant the symlink directly at the
// fixed `.harness/oia-manifest.json` path inside its own repo, redirecting
// the write to overwrite an arbitrary file the process can reach.
//
// A prior disclosure (PR #587, 2026-12-15, still unmerged) fixed genome.ts
// and score.ts on its own branch but never exported the guard helpers for
// anything outside analyze-repo.ts to reuse, and never touched
// threat-model.ts at all. Two rounds of independent adversarial critique
// reviewing *this* fix (same night) found three further unfixed sibling
// instances, none named by any prior disclosure: sbom-cmd.ts,
// oia-manifest.ts, and subcommands.ts's witness-sign command
// (`.harness/witness.json`). This suite proves the bug non-vacuously (a
// real sentinel file gets overwritten pre-fix) across all six, and proves
// the shared `unsafeOutPathError` guard closes it without changing any
// safe-path behavior.

import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { genomeCmd } from '../src/genome.js';
import { scoreCmd } from '../src/score.js';
import { threatModelCmd } from '../src/threat-model.js';
import { sbomCmd } from '../src/sbom-cmd.js';
import { oiaManifestCmd } from '../src/oia-manifest.js';
import { sign } from '../src/subcommands.js';
import { unsafeOutPathError, isSymlink, isRegularFile } from '../src/analyze-repo.js';

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'out-symlink-repo-'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'vitest' } }), 'utf-8');
  await mkdir(join(dir, '__tests__'), { recursive: true });
  await writeFile(join(dir, '__tests__', 'a.test.ts'), 'test();', 'utf-8');
  return dir;
}

// genome/score/threat-model: caller passes an absolute `--out <path>`.
// sbom: caller passes `--out=<path>` (absolute paths bypass its dir-relative resolve).
// oia-manifest: no --out flag at all — the write target is always
// `<repo>/.harness/oia-manifest.json`, so the attack plants the symlink
// *inside the analyzed repo itself* rather than at an operator-chosen path.
const CASES: Array<{
  name: string;
  cmd: (args: string[]) => Promise<{ code: number; lines: string[] }>;
  /** Given a repo dir and a target out path, returns the CLI args and the actual write-target path to symlink. */
  invoke: (repo: string, outPath: string) => { args: string[]; writeTarget: string };
}> = [
  { name: 'genome', cmd: genomeCmd, invoke: (repo, outPath) => ({ args: [repo, '--out', outPath], writeTarget: outPath }) },
  { name: 'score', cmd: scoreCmd, invoke: (repo, outPath) => ({ args: [repo, '--out', outPath], writeTarget: outPath }) },
  { name: 'threat-model', cmd: threatModelCmd, invoke: (repo, outPath) => ({ args: [repo, '--out', outPath], writeTarget: outPath }) },
  { name: 'sbom', cmd: sbomCmd, invoke: (repo, outPath) => ({ args: [repo, `--out=${outPath}`], writeTarget: outPath }) },
  {
    name: 'oia-manifest',
    cmd: oiaManifestCmd,
    // No --out flag exists; the symlink must be planted at the fixed path
    // the command always writes to, inside the repo it's analyzing.
    invoke: (repo) => ({ args: [repo], writeTarget: join(repo, '.harness', 'oia-manifest.json') }),
  },
];

describe('out-path-symlink guard (CWE-59)', () => {
  for (const { name, cmd, invoke } of CASES) {
    it(`harness ${name} refuses a symlinked output target and never overwrites the sentinel`, async () => {
      const repo = await makeRepo();
      const scratch = await mkdtemp(join(tmpdir(), 'out-symlink-scratch-'));
      const sentinel = join(scratch, 'sentinel.txt');
      await writeFile(sentinel, 'DO-NOT-OVERWRITE', 'utf-8');
      const outPath = join(scratch, 'out.json');

      const { args, writeTarget } = invoke(repo, outPath);
      await mkdir(join(writeTarget, '..'), { recursive: true });
      await symlink(sentinel, writeTarget);

      const result = await cmd(args);

      expect(result.code).not.toBe(0);
      expect(result.lines.join('\n')).toMatch(/symlink|not a regular file/i);
      expect(await readFile(sentinel, 'utf-8')).toBe('DO-NOT-OVERWRITE');
    });

    it(`harness ${name} still writes normally when the output path is a plain, non-existent file`, async () => {
      // The command's overall exit code reflects the analyzed repo's
      // verdict/grade/check result (e.g. 'blocked' on a thin fixture),
      // independent of whether the write itself succeeded — so this
      // asserts the write happened and was never refused as unsafe, not
      // that the overall exit code is 0.
      const repo = await makeRepo();
      const scratch = await mkdtemp(join(tmpdir(), 'out-symlink-scratch-ok-'));
      const outPath = join(scratch, 'out.json');
      const { args, writeTarget } = invoke(repo, outPath);
      if (writeTarget !== outPath) {
        // oia-manifest: nothing to pre-create; the fixed target just must not exist yet.
        await rm(writeTarget, { force: true });
      }

      const result = await cmd(args);

      expect(result.lines.join('\n')).not.toMatch(/out-path-unsafe|unsafe/i);
      expect(existsSync(writeTarget)).toBe(true);
    });
  }

  describe('harness sign (witness.json)', () => {
    const ORIGINAL_KEY = process.env.WITNESS_SIGNING_KEY;

    async function makeManifestRepo(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), 'out-symlink-sign-repo-'));
      await mkdir(join(dir, '.harness'), { recursive: true });
      await writeFile(
        join(dir, '.harness', 'manifest.json'),
        JSON.stringify({ vars: { name: 'fixture' }, files: { 'README.md': 'a'.repeat(64) } }),
        'utf-8',
      );
      return dir;
    }

    it('refuses a symlinked .harness/witness.json and never overwrites the sentinel', async () => {
      process.env.WITNESS_SIGNING_KEY = 'a'.repeat(64);
      const repo = await makeManifestRepo();
      const scratch = await mkdtemp(join(tmpdir(), 'out-symlink-sign-scratch-'));
      const sentinel = join(scratch, 'sentinel.txt');
      await writeFile(sentinel, 'DO-NOT-OVERWRITE', 'utf-8');
      await symlink(sentinel, join(repo, '.harness', 'witness.json'));

      const result = await sign([repo]);

      expect(result.code).not.toBe(0);
      expect(result.lines.join('\n')).toMatch(/symlink|not a regular file/i);
      expect(await readFile(sentinel, 'utf-8')).toBe('DO-NOT-OVERWRITE');
      process.env.WITNESS_SIGNING_KEY = ORIGINAL_KEY;
    });

    it('still writes witness.json normally when the path is a plain, non-existent file', async () => {
      process.env.WITNESS_SIGNING_KEY = 'a'.repeat(64);
      const repo = await makeManifestRepo();

      const result = await sign([repo]);

      expect(result.lines.join('\n')).not.toMatch(/out-path-unsafe|unsafe/i);
      expect(existsSync(join(repo, '.harness', 'witness.json'))).toBe(true);
      process.env.WITNESS_SIGNING_KEY = ORIGINAL_KEY;
    });
  });

  it('unsafeOutPathError flags a symlink and a non-regular-file, accepts a plain file and a fresh path', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'out-symlink-unit-'));
    const target = join(scratch, 'real.txt');
    await writeFile(target, 'x', 'utf-8');
    const link = join(scratch, 'link.txt');
    await symlink(target, link);
    const fresh = join(scratch, 'fresh.txt');
    const plain = join(scratch, 'plain.txt');
    await writeFile(plain, 'x', 'utf-8');

    expect(unsafeOutPathError(link)).toMatch(/symlink|not a regular file/i);
    expect(unsafeOutPathError(fresh)).toBeNull();
    expect(unsafeOutPathError(plain)).toBeNull();
    expect(isSymlink(link)).toBe(true);
    expect(isSymlink(plain)).toBe(false);
    expect(isRegularFile(plain)).toBe(true);
    expect(isRegularFile(link)).toBe(false);
  });
});
