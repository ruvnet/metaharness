// SPDX-License-Identifier: MIT
//
// `--from-existing` ruflo-eject pipeline.
//
// Lift an existing ruflo install (agents/skills/commands/CLAUDE.md/.claude/)
// into a new, renamed harness so the user owns the future without losing
// the customisations they've made.
//
// Eject rules (load-bearing — these define what "eject" MEANS):
//   1. agents/  — copied verbatim, every `claude-flow` / `ruflo` reference
//      in YAML frontmatter and prose rewritten to <new-name>
//   2. skills/  — same treatment as agents/
//   3. commands/ — same treatment, plus the binary name in code fences
//      (`npx claude-flow` -> `npx <new-name>`)
//   4. CLAUDE.md — the project's CLAUDE.md is copied. References to
//      "ruflo" / "claude-flow" in prose are rewritten unless they appear
//      inside ruflo-attribution sections the user explicitly marked
//      (the "<!-- ruflo-attribution-block -->" comment markers).
//   5. .claude/settings.json — copied, but the `mcpServers.claude-flow`
//      key is renamed to the harness's name; permissions are merged.
//   6. .claude-flow/ — NOT copied. This is ruflo's local state (memory,
//      session logs). It's per-install; the user starts fresh.
//   7. .mcp.json — copied with rewrite.
//
// Per ADR-016 (Migration for ruflo users), the eject is one-way: the
// resulting harness is independent of ruflo and gets kernel updates via
// @metaharness/kernel npm peer, not via re-init.

import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { validateHarnessName } from './renderer.js';

const RUFLO_NAMES = ['ruflo', 'claude-flow', '@claude-flow/cli', '@claude-flow'];

export interface EjectPlan {
  /** Source ruflo project root. */
  source: string;
  /** New harness name (kebab-case). */
  newName: string;
  /** Files we'd copy + rewrite, relative to source. */
  files: string[];
  /** Files we'd skip on purpose (with reason). */
  skipped: Array<{ path: string; reason: string }>;
}

const COPY_DIRS = ['agents', 'skills', 'commands', '.claude'] as const;
const COPY_FILES = ['CLAUDE.md', '.mcp.json'] as const;
const SKIP_DIRS = ['.claude-flow', 'node_modules', '.git', 'dist', 'target', '.cache'] as const;

/** Per-user or machine-local entries under .claude/ that must not travel with the harness. */
const LOCAL_ONLY: Record<string, string> = {
  '.claude/settings.local.json': 'per-user settings, may hold credentials',
  '.claude/.credentials.json': 'credentials',
  '.claude/worktrees': 'local git worktrees',
};

function toPosix(p: string): string {
  return p.split(sep).join(posix.sep);
}

async function isLink(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isSymbolicLink() ?? false;
}

async function walkDir(root: string, current: string, into: string[], skipped: EjectPlan['skipped']): Promise<void> {
  if (SKIP_DIRS.some(s => current.endsWith(sep + s) || current === root + sep + s)) return;
  const entries = await readdir(current, { withFileTypes: true });
  for (const e of entries) {
    if (SKIP_DIRS.includes(e.name as (typeof SKIP_DIRS)[number])) continue;
    const full = join(current, e.name);
    const rel = toPosix(relative(root, full));
    if (LOCAL_ONLY[rel]) {
      skipped.push({ path: rel, reason: LOCAL_ONLY[rel] });
      continue;
    }
    if (e.isSymbolicLink()) {
      skipped.push({ path: rel, reason: 'symbolic link' });
      continue;
    }
    if (e.isDirectory()) await walkDir(root, full, into, skipped);
    else if (e.isFile()) into.push(toPosix(relative(root, full)));
  }
}

/**
 * Plan an eject without performing the copy. Useful for previewing what
 * would happen.
 */
export async function planEject(source: string, newName: string): Promise<EjectPlan> {
  if (!existsSync(source)) {
    throw new Error(`source does not exist: ${source}`);
  }
  const files: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];

  for (const d of COPY_DIRS) {
    const dir = join(source, d);
    if (await isLink(dir)) skipped.push({ path: d, reason: 'symbolic link' });
    else if (existsSync(dir)) {
      await walkDir(source, dir, files, skipped);
    }
  }
  for (const f of COPY_FILES) {
    if (await isLink(join(source, f))) skipped.push({ path: f, reason: 'symbolic link' });
    else if (existsSync(join(source, f))) files.push(f);
  }

  // Honest reporting of what we left behind on purpose.
  if (existsSync(join(source, '.claude-flow'))) {
    skipped.push({ path: '.claude-flow/', reason: 'ruflo local state — eject starts fresh' });
  }
  if (existsSync(join(source, 'node_modules'))) {
    skipped.push({ path: 'node_modules/', reason: 'will be reinstalled by the harness' });
  }
  return { source, newName, files, skipped };
}

/**
 * Rewrite content: every ruflo/claude-flow name reference becomes the new
 * harness name. Skips ATTRIBUTION blocks (marked with HTML comments) so
 * the user can keep "Powered by ruflo" if they want.
 */
export function rewriteContent(content: string, newName: string): string {
  // Skip content between attribution markers entirely.
  const attributionRe = /<!--\s*ruflo-attribution-block\s*-->[\s\S]*?<!--\s*\/ruflo-attribution-block\s*-->/gi;
  const placeholder = '\x00ATTR\x00';
  const blocks: string[] = [];
  const stashed = content.replace(attributionRe, m => {
    blocks.push(m);
    return placeholder;
  });

  let out = stashed;
  for (const ruflo of RUFLO_NAMES) {
    // Word-boundary-aware replace. \b doesn't recognise @, so we anchor with
    // lookbehind on a non-word boundary or string start.
    const escaped = ruflo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![\\w@/-])${escaped}(?![\\w/-])`, 'g');
    out = out.replace(re, newName);
  }

  // MCP tool names embed the server key, which .mcp.json renames.
  out = out.replace(/\bmcp__(?:claude-flow|ruflo)__/g, () => `mcp__${newName}__`);

  // Restore attribution blocks unchanged.
  let i = 0;
  out = out.replace(new RegExp(placeholder, 'g'), () => blocks[i++] ?? '');
  return out;
}

/**
 * Apply an eject plan. Copies each file with rewrite, then writes a
 * .harness/manifest.json marking the harness as ejected from <source>.
 */
export async function applyEject(
  plan: EjectPlan,
  targetDir: string,
  generatorVersion: string,
): Promise<{ written: string[]; manifestPath: string }> {
  if (existsSync(targetDir)) {
    throw new Error(`target exists: ${targetDir} (pick a new dir)`);
  }

  await mkdir(targetDir, { recursive: true });
  const written: string[] = [];

  for (const rel of plan.files) {
    const src = join(plan.source, ...rel.split('/'));
    const dst = join(targetDir, ...rel.split('/'));
    await mkdir(dirname(dst), { recursive: true });
    const raw = await readFile(src);
    if (isUtf8(raw) && !raw.includes(0)) {
      await writeFile(dst, rewriteContent(raw.toString('utf-8'), plan.newName), {
        encoding: 'utf-8',
        mode: (await stat(src)).mode & 0o777,
      });
    } else {
      await copyFile(src, dst); // binary: nothing to rewrite
    }
    written.push(rel);
  }

  // Manifest marks the eject so future `harness upgrade` knows this is a
  // one-way independent harness, not a generated-from-template install.
  const manifest = {
    schema: 1,
    generator: generatorVersion,
    template: 'eject-from-ruflo',
    template_version: '0.0.0',
    vars: { name: plan.newName },
    hosts: ['claude-code'],
    ejected_from: plan.source,
    generated_at: new Date().toISOString(),
    files: {} as Record<string, string>,
    skipped_on_eject: plan.skipped,
  };
  const manifestPath = join(targetDir, '.harness', 'manifest.json');
  await mkdir(dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
  written.push('.harness/manifest.json');

  return { written, manifestPath };
}

/**
 * The `metaharness <name> --from-existing <dir>` command. Prints the plan;
 * writes only with `apply`. Returns the process exit code.
 */
export async function runEject(opts: {
  source: string;
  name: string | undefined;
  targetDir: string | undefined;
  apply: boolean;
  generatorVersion: string;
}): Promise<number> {
  if (!opts.name) {
    console.log('To eject, name the new harness: npx metaharness <name> --from-existing <dir> [--target <path>] --yes');
    return 0;
  }
  const valid = validateHarnessName(opts.name);
  if (!valid.valid) {
    console.error(`Invalid harness name "${opts.name}": ${valid.reason}`);
    return 2;
  }
  const source = resolve(opts.source);
  const target = resolve(opts.targetDir ?? opts.name);
  try {
    const plan = await planEject(source, opts.name);
    for (const s of plan.skipped) console.log(`Skip: ${s.path} (${s.reason})`);
    if (!opts.apply) {
      console.log(`Would write ${plan.files.length} files to ${target}. Re-run with --yes to write them.`);
      return 0;
    }
    const { written, manifestPath } = await applyEject(plan, target, opts.generatorVersion);
    console.log(`Ejected ${opts.name} into ${target}`);
    console.log(`Files: ${written.length}`);
    console.log(`Manifest: ${manifestPath}`);
    const runs = await filesRunningPackage(target, written, opts.name);
    if (runs.length > 0) {
      console.log(`Warning: ${runs.length} file(s) now run the npm package "${opts.name}", which may not exist or may belong to someone else.`);
      console.log('Publish it, or point these at a package you trust, before you use the harness:');
      for (const f of runs) console.log(`  ${f}`);
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/** Package names that `text` runs through npx, in a shell command or an MCP server entry. */
function npxPackages(text: string, json: boolean): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/\bnpx(?:\s+-\S+)*\s+([a-z][\w-]*)/g)) names.add(m[1]);
  if (json) {
    // "command": "npx", "args": ["-y", "<name>@latest", ...]
    for (const part of text.split('"npx"').slice(1)) {
      for (const m of part.slice(0, 200).matchAll(/"([a-z][\w-]*)(?:@[^"]*)?"/g)) names.add(m[1]);
    }
  }
  return names;
}

/** Written files with an `npx <name>` command or an npx MCP server for <name>. */
async function filesRunningPackage(dir: string, files: string[], name: string): Promise<string[]> {
  const hits: string[] = [];
  for (const f of files) {
    const text = await readFile(join(dir, ...f.split('/')), 'utf-8');
    if (npxPackages(text, f.endsWith('.json')).has(name)) hits.push(f);
  }
  return hits;
}
