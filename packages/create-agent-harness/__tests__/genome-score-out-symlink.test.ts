// SPDX-License-Identifier: MIT
//
// `harness genome`/`harness score` --out must never write through a symlink.
// Mirrors analyze-repo.test.ts's "does not write its outputs through a
// symlink in the repo" case (same no-exec/no-untrusted-write invariant,
// applied to genome.ts's and score.ts's own --out paths, which had no such
// guard: a repo under analysis — e.g. a fresh clone or a checked-out PR
// branch — could plant a symlink at the --out target and have the genome/
// score JSON silently overwrite whatever it points at).

import { describe, it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { genomeCmd } from '../src/genome.js';
import { scoreCmd } from '../src/score.js';

async function rustRepoDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'genome-score-rust-'));
  await writeFile(join(dir, 'README.md'), 'ruvector — a Rust + WASM vector and agentic database. cargo build, clippy, HNSW.', 'utf-8');
  await writeFile(join(dir, 'Cargo.toml'), '[package]\nname = "ruvector"\nedition = "2021"\n[dependencies]\nserde = "1"', 'utf-8');
  await mkdir(join(dir, '.github', 'workflows'), { recursive: true });
  await writeFile(join(dir, '.github', 'workflows', 'ci.yml'), 'name: ci', 'utf-8');
  return dir;
}

describe('genomeCmd --out refuses to write through a symlink', () => {
  it('does not overwrite a symlink target outside the analyzed repo', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'genome-outside-'));
    const victim = join(outside, 'keep.txt');
    await writeFile(victim, 'original', 'utf-8');
    const dir = await rustRepoDir();
    const outTarget = join(dir, 'genome.json');
    await symlink(victim, outTarget);

    const r = await genomeCmd([dir, '--out', outTarget]);

    expect(await readFile(victim, 'utf-8')).toBe('original');
    expect((await lstat(outTarget)).isSymbolicLink()).toBe(true);
    expect(r.lines.join('\n')).toMatch(/symlink|not a regular file/);
  });

  it('writes normally when --out is a plain (non-symlink) path', async () => {
    const dir = await rustRepoDir();
    const outTarget = join(dir, 'genome.json');

    const r = await genomeCmd([dir, '--out', outTarget]);

    expect(r.lines.join('\n')).not.toMatch(/out-path-unsafe|refusing to write/);
    const written = JSON.parse(await readFile(outTarget, 'utf-8'));
    expect(written.repo_type).toBeTruthy();
  });

  it('writes normally when --out already exists as a plain file (overwrite case)', async () => {
    const dir = await rustRepoDir();
    const outTarget = join(dir, 'genome.json');
    await writeFile(outTarget, '{"stale":true}', 'utf-8');

    const r = await genomeCmd([dir, '--out', outTarget]);

    expect(r.lines.join('\n')).not.toMatch(/out-path-unsafe|refusing to write/);
    const written = JSON.parse(await readFile(outTarget, 'utf-8'));
    expect(written.stale).toBeUndefined();
    expect(written.repo_type).toBeTruthy();
  });
});

describe('scoreCmd --out refuses to write through a symlink', () => {
  it('does not overwrite a symlink target outside the analyzed repo', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'score-outside-'));
    const victim = join(outside, 'keep.txt');
    await writeFile(victim, 'original', 'utf-8');
    const dir = await rustRepoDir();
    const outTarget = join(dir, 'score.json');
    await symlink(victim, outTarget);

    const r = await scoreCmd([dir, '--out', outTarget]);

    expect(await readFile(victim, 'utf-8')).toBe('original');
    expect((await lstat(outTarget)).isSymbolicLink()).toBe(true);
    expect(r.lines.join('\n')).toMatch(/symlink|not a regular file/);
  });

  it('writes normally when --out is a plain (non-symlink) path', async () => {
    const dir = await rustRepoDir();
    const outTarget = join(dir, 'score.json');

    const r = await scoreCmd([dir, '--out', outTarget]);

    expect(r.lines.join('\n')).not.toMatch(/out-path-unsafe|refusing to write/);
    const written = JSON.parse(await readFile(outTarget, 'utf-8'));
    expect(written.schema).toBeTruthy();
  });
});
