// SPDX-License-Identifier: MIT
//
// `harness score <path>` — 19th subcommand (iter 111). Priority 2 from the
// user's roadmap. Aggregates 5 dimensions into a single 0–100 score plus a
// per-dimension breakdown.
//
// Dimensions + weights (from the user's spec):
//   - Repo understanding   (25%) — meta.surface + meta.kernel_version + diag verdict
//   - Agent usefulness     (25%) — count of agents + skills + commands
//   - MCP safety           (20%) — mcp-policy.json default-deny + audit + no risky perms
//   - Test coverage        (15%) — presence of __tests__/ or tests/ + ci wiring
//   - Publish readiness    (15%) — witness present + sbom emit-able + npm pack ready
//
// Modes: text (default) · --json · --bundle (ADR-031 schema-1 envelope) · --out <file>.
//
// Verdict + exit code:
//   - score ≥ 85  → 'A' (exit 0, the target the user named)
//   - score ≥ 70  → 'B' (exit 0)
//   - score ≥ 50  → 'C' (exit 1, needs work)
//   - score <  50 → 'F' (exit 2, blocked)

import { existsSync, statSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { redactSecretsDeep } from './redact.js';
import { scanMcp } from './mcp-scan.js';

export type SubcommandResult = { code: number; lines: string[] };

/**
 * #15 — schema discriminator for the `harness score` badge JSON (`--json` / `--out`). It lets a
 * downstream consumer detect this shape at the data layer and REFUSE the wrong one: `harness score`
 * (this flat badge set) and `metaharness score` (the repo-scorecard, numeric `schema: 1`) are
 * DIFFERENT operations with different keys, and an unmarked badge blob silently mis-parsed as the
 * metaharness scorecard (every numeric field defaulting to 0). A string id is unambiguously distinct
 * from the numeric `schema: 1`.
 */
export const HARNESS_SCORE_SCHEMA = 'harness-quickcheck-v1';

interface DimensionScore {
  name: string;
  weight: number; // 0..1
  score: number;  // 0..100
  signals: string[]; // human-readable evidence
}

export interface Scorecard {
  schema: 1;
  generatedAt: string;
  dir: string;
  overall: number;       // 0..100
  grade: 'A' | 'B' | 'C' | 'F';
  dimensions: DimensionScore[];
  badges: {              // the README badge set the user asked for
    score: number;
    mcpRisk: 'Low' | 'Medium' | 'High' | 'None';
    releaseReady: boolean;
    testsDetected: boolean;
    sbom: boolean;
    witnessSigned: boolean;
  };
  exitCode: 0 | 1 | 2;
}

// --- helpers ---------------------------------------------------------------

function safeReadJson(path: string): any | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

function dirExists(dir: string, sub: string): boolean {
  try {
    return existsSync(join(dir, sub)) && statSync(join(dir, sub)).isDirectory();
  } catch {
    return false;
  }
}

function fileExists(dir: string, sub: string): boolean {
  try {
    return existsSync(join(dir, sub)) && statSync(join(dir, sub)).isFile();
  } catch {
    return false;
  }
}

// Dream Cycle 2026-10-25 (generator-genome). A non-empty-directory-entry
// check (e.g. a bare entry count > 0) is satisfied by `mkdir -p tests/unit`
// with zero files anywhere — the top-level `tests/` entry is the (empty)
// `unit` dir itself. Walks the subtree (bounded depth) for a real FILE.
// Shared core so every "does this directory actually contain a real file"
// check (presence via `hasAnyFile`, or a per-entry count via
// `countRealEntries` below) applies the identical empty-dir rule.
function hasAnyFileAt(startPath: string, maxDepth: number): boolean {
  const stack: Array<{ p: string; depth: number }> = [{ p: startPath, depth: 0 }];
  while (stack.length) {
    const { p, depth } = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(p);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      const full = join(p, name);
      let isDir: boolean;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) return true;
      if (depth < maxDepth) stack.push({ p: full, depth: depth + 1 });
    }
  }
  return false;
}

function hasAnyFile(dir: string, sub: string, maxDepth = 4): boolean {
  if (!dirExists(dir, sub)) return false;
  return hasAnyFileAt(join(dir, sub), maxDepth);
}

// Dream Cycle 2026-11-30 (generator-genome). `scoreAgentUsefulness`'s own
// `countDir()` had the identical empty-dir gap `hasAnyFile` above closed for
// `scoreTestCoverage` on 2026-10-25, but was never ported here: it counted
// raw top-level directory ENTRIES, so `mkdir -p src/agents/a src/agents/b`
// with zero files inside still counted as "2 agents" worth of credit. Counts
// each top-level entry as real only if it's a file, or a directory that
// contains at least one real file somewhere within it (bounded depth) — a
// flat `src/agents/foo.ts` still counts as 1, and an agent organized as a
// subdirectory of several files still counts as 1 (not one per file), so a
// real multi-file agent/skill/command is scored identically to before.
function countRealEntries(dir: string, sub: string, maxDepth = 4): number {
  if (!dirExists(dir, sub)) return 0;
  const target = join(dir, sub);
  let entries: string[];
  try {
    entries = readdirSync(target);
  } catch {
    return 0;
  }
  let count = 0;
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const full = join(target, name);
    let isDir: boolean;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) {
      count++;
      continue;
    }
    if (hasAnyFileAt(full, Math.max(0, maxDepth - 1))) count++;
  }
  return count;
}

// --- dimension scorers (pure-ish — they read disk but no exec) -------------

function scoreRepoUnderstanding(dir: string, manifest: any): DimensionScore {
  const signals: string[] = [];
  let s = 0;
  if (manifest) {
    s += 35;
    signals.push('manifest.json present');
    if (manifest.meta?.surface) {
      s += 20;
      signals.push(`surface=${manifest.meta.surface}`);
    }
    if (manifest.meta?.kernel_version) {
      s += 25;
      signals.push(`kernel=${manifest.meta.kernel_version}`);
    }
    if (Array.isArray(manifest.hosts) && manifest.hosts.length > 0) {
      s += 20;
      signals.push(`host(s)=${manifest.hosts.join(', ')}`);
    }
  } else {
    signals.push('no manifest — cannot identify what this harness is');
  }
  return { name: 'Repo understanding', weight: 0.25, score: Math.min(100, s), signals };
}

function scoreAgentUsefulness(dir: string): DimensionScore {
  const signals: string[] = [];
  let s = 0;
  const agents = countRealEntries(dir, 'src/agents');
  const skills = countRealEntries(dir, '.claude/skills');
  const commands = countRealEntries(dir, '.claude/commands');
  if (agents > 0) {
    s += Math.min(40, agents * 10);
    signals.push(`${agents} agent(s) in src/agents/`);
  }
  if (skills > 0) {
    s += Math.min(30, skills * 15);
    signals.push(`${skills} skill(s) in .claude/skills/`);
  }
  if (commands > 0) {
    s += Math.min(30, commands * 15);
    signals.push(`${commands} command(s) in .claude/commands/`);
  }
  if (s === 0) signals.push('no agents / skills / commands found');
  return { name: 'Agent usefulness', weight: 0.25, score: Math.min(100, s), signals };
}

interface McpScore extends DimensionScore {
  mcpRisk: 'None' | 'Low' | 'Medium' | 'High';
}

// Distinguishes "no policy file" (safe — MCP not in use) from "policy file
// present but unreadable/malformed/JSON-null/not-an-object" (unsafe — the
// declared policy cannot be verified, so it must NOT be collapsed into the
// same safe state as no policy at all). `safeReadJson` alone cannot tell
// these apart: it returns `null` for both a missing file AND a present file
// containing malformed JSON or the literal JSON value `null`.
function readMcpPolicyFile(dir: string): { present: boolean; valid: boolean; policy: Record<string, unknown> | null } {
  if (!fileExists(dir, '.harness/mcp-policy.json')) {
    return { present: false, valid: true, policy: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(join(dir, '.harness', 'mcp-policy.json'), 'utf-8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { present: true, valid: true, policy: parsed };
    }
    return { present: true, valid: false, policy: null }; // valid JSON, but null/array/primitive
  } catch {
    return { present: true, valid: false, policy: null }; // malformed JSON
  }
}

function scoreMcpSafety(dir: string): McpScore {
  const signals: string[] = [];
  const { present: policyPresent, valid: policyValid, policy } = readMcpPolicyFile(dir);

  if (policyPresent && !policyValid) {
    // Fail closed: a present-but-unverifiable policy is the OPPOSITE of "not
    // in use" — it means MCP governance was attempted but cannot be trusted.
    signals.push('MCP policy file present but invalid (null, non-object, or malformed JSON) — cannot verify safety, treated as High risk');
    return { name: 'MCP safety', weight: 0.2, score: 0, signals, mcpRisk: 'High' };
  }

  // "In use" is decided by scanMcp()'s mcpEnabled, which also sees a server
  // registered only in .claude/settings.json (#280). A present-but-unparseable
  // .mcp.json must still count as in-use so it cannot fail open to 'None'.
  const scan = scanMcp(dir);
  const hasMcp = scan.mcpEnabled || policyPresent || fileExists(dir, '.mcp.json');
  if (!hasMcp) {
    signals.push('MCP not in use (mode=off — safest)');
    return { name: 'MCP safety', weight: 0.2, score: 100, signals, mcpRisk: 'None' };
  }
  let s = 0;
  let risk: 'None' | 'Low' | 'Medium' | 'High' = 'Low';
  if (policy?.defaultDeny === true) {
    s += 40;
    signals.push('default-deny ON');
  } else {
    risk = 'High';
    signals.push('default-deny OFF — dangerous');
  }
  if (policy?.auditLog === true) {
    s += 15;
    signals.push('audit-log ON');
  }
  if (policy?.allowShell === false || policy?.allowShell == null) {
    s += 15;
    signals.push('shell gated');
  } else {
    risk = 'High';
    signals.push('shell ALLOWED — risky');
  }
  if (policy?.allowNetwork === false || policy?.allowNetwork == null) {
    s += 15;
    signals.push('network gated');
  } else {
    if (risk !== 'High') risk = 'Medium';
    signals.push('network ALLOWED');
  }
  if (policy?.allowFileWrite === false || policy?.allowFileWrite == null) {
    s += 15;
    signals.push('file-write gated');
  } else {
    if (risk !== 'High') risk = 'Medium';
    signals.push('file-write ALLOWED');
  }
  // The policy-boolean walk above can only ever see what
  // `.harness/mcp-policy.json` itself declares. `scanMcp()` (already called
  // above for `mcpEnabled`) additionally inspects `.claude/settings.json`'s
  // `permissions.allow` for risks no policy-file field can express: a
  // wildcard tool permission (`wildcard-tool-perm`, e.g. `mcp__*__*`/`*`) or
  // an unrestricted/risky shell allow-rule (`unrestricted-bash-allow`/
  // `risky-bash-allow`, e.g. `Bash(*)`). A harness can report a perfectly
  // safe policy (defaultDeny:true, every allow* false) while settings.json
  // grants exactly one of these — scoreMcpSafety() used to have no way to
  // see that, so `mcpRisk` stayed 'Low'/'Medium' and the 2026-09-20
  // grade-cap fix (#336/#337) never got a chance to fire. Deliberately
  // scoped to these 3 settings.json-only finding ids (not `scan.worst`
  // wholesale): several *other* scanMcp() findings (`no-approval-gate`,
  // `no-timeout`, `no-call-budget`, `no-secret-guard`) are driven by policy
  // fields or settings.json's `deny` list this function doesn't otherwise
  // score, and `no-secret-guard` in particular fires merely from an absent
  // `.claude/settings.json` — escalating on those would flag real harnesses
  // (and break every pre-existing fixture here) for gaps unrelated to this
  // bug. Escalate (never downgrade) to match the real settings.json grant.
  const hasHighSettingsRisk = scan.findings.some((f) => f.id === 'wildcard-tool-perm' || f.id === 'unrestricted-bash-allow');
  const hasMediumSettingsRisk = scan.findings.some((f) => f.id === 'risky-bash-allow');
  if (hasHighSettingsRisk && risk !== 'High') {
    risk = 'High';
    signals.push('settings.json grants a HIGH-severity MCP tool/shell permission scanMcp() detects (not visible in mcp-policy.json alone)');
  } else if (hasMediumSettingsRisk && risk === 'Low') {
    risk = 'Medium';
    signals.push('settings.json grants a risky shell allow-rule scanMcp() detects (not visible in mcp-policy.json alone)');
  }
  return { name: 'MCP safety', weight: 0.2, score: Math.min(100, s), signals, mcpRisk: risk };
}

function scoreTestCoverage(dir: string): DimensionScore {
  const signals: string[] = [];
  let s = 0;
  // Dream Cycle 2026-10-25: an empty test directory (dirExists true, zero
  // files anywhere in the subtree) previously still earned full credit here.
  const hasTests = ['__tests__', 'tests', 'test'].some((d) => hasAnyFile(dir, d));
  if (hasTests) {
    s += 50;
    signals.push('test directory present');
  }
  const pkg = safeReadJson(join(dir, 'package.json'));
  if (pkg?.scripts?.test) {
    s += 25;
    signals.push(`npm test → ${pkg.scripts.test}`);
  }
  if (dirExists(dir, '.github/workflows')) {
    s += 25;
    signals.push('CI workflow present');
  }
  if (s === 0) signals.push('no test signals detected');
  return { name: 'Test coverage', weight: 0.15, score: Math.min(100, s), signals };
}

interface PublishScore extends DimensionScore {
  witnessSigned: boolean;
  sbom: boolean;
  releaseReady: boolean;
}

function scorePublishReadiness(dir: string, manifest: any): PublishScore {
  const signals: string[] = [];
  let s = 0;
  const witnessSigned = fileExists(dir, '.harness/witness.json');
  if (witnessSigned) {
    s += 40;
    signals.push('witness.json present');
  }
  // sbom.json is emitted by `harness sbom`; presence indicates the operator
  // has at least run it once. Even if it's not committed, presence is the
  // strong publish-readiness signal.
  const sbom = fileExists(dir, 'sbom.json') || fileExists(dir, '.harness/sbom.json');
  if (sbom) {
    s += 20;
    signals.push('SBOM present');
  }
  const pkg = safeReadJson(join(dir, 'package.json'));
  if (pkg?.name && pkg?.version) {
    s += 20;
    signals.push(`pkg=${pkg.name}@${pkg.version}`);
  }
  if (Array.isArray(manifest?.hosts) && manifest.hosts.length > 0 && pkg?.bin) {
    s += 20;
    signals.push('bin entry present (npx-runnable)');
  } else if (pkg?.bin) {
    s += 10;
    signals.push('bin entry present');
  }
  if (s === 0) signals.push('no publish signals — run harness validate first');
  const releaseReady = s >= 70;
  return { name: 'Publish readiness', weight: 0.15, score: Math.min(100, s), signals, witnessSigned, sbom, releaseReady };
}

// --- overall ---------------------------------------------------------------

export function buildScorecard(dir: string, generatedAt: string = new Date().toISOString()): Scorecard {
  const manifest = safeReadJson(join(dir, '.harness', 'manifest.json'));
  const repoUnderstanding = scoreRepoUnderstanding(dir, manifest);
  const agentUsefulness = scoreAgentUsefulness(dir);
  const mcpSafety = scoreMcpSafety(dir);
  const testCoverage = scoreTestCoverage(dir);
  const publishReadiness = scorePublishReadiness(dir, manifest);

  const dims: DimensionScore[] = [repoUnderstanding, agentUsefulness, mcpSafety, testCoverage, publishReadiness];
  const overall = Math.round(dims.reduce((sum, d) => sum + d.weight * d.score, 0));

  let grade: 'A' | 'B' | 'C' | 'F';
  let exitCode: 0 | 1 | 2;
  if (overall >= 85) {
    grade = 'A';
    exitCode = 0;
  } else if (overall >= 70) {
    grade = 'B';
    exitCode = 0;
  } else if (overall >= 50) {
    grade = 'C';
    exitCode = 1;
  } else {
    grade = 'F';
    exitCode = 2;
  }

  // MCP safety is only 20% of the weighted composite, so a harness that
  // scores well on the other 4 dimensions can average its way to Grade A/B
  // while `mcpRisk` is 'High' (e.g. unrestricted shell execution allowed).
  // A "Grade A, MCP Risk: High" badge pair is a contradiction a reviewer or
  // CI gate could miss — never let the composite mask a High MCP risk.
  if (mcpSafety.mcpRisk === 'High' && (grade === 'A' || grade === 'B')) {
    grade = 'C';
    exitCode = 1;
  }

  // Same masking failure mode as the grade cap above, but for the
  // `releaseReady` badge specifically: `scorePublishReadiness` computes it
  // from its own dimension alone, so a High MCP risk could otherwise ship a
  // "Grade C, Release Ready: true" badge pair — still a contradiction, just
  // one dimension over. `releaseReady` can never be true when MCP risk is High.
  const releaseReady = publishReadiness.releaseReady && mcpSafety.mcpRisk !== 'High';

  // Detect tests: any of __tests__/ tests/ test/.
  const testsDetected = testCoverage.score > 0;

  return {
    schema: 1,
    generatedAt,
    dir,
    overall,
    grade,
    dimensions: dims,
    badges: {
      score: overall,
      mcpRisk: mcpSafety.mcpRisk,
      releaseReady,
      testsDetected,
      sbom: publishReadiness.sbom,
      witnessSigned: publishReadiness.witnessSigned,
    },
    exitCode,
  };
}

// --- formatting ------------------------------------------------------------

function bar(score: number): string {
  const width = 20;
  const filled = Math.round((score / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function yn(b: boolean): string {
  return b ? 'Yes' : 'No';
}

export function formatScorecard(sc: Scorecard): string[] {
  const out: string[] = [];
  out.push(`harness score — ${sc.dir}`);
  out.push('');
  out.push(`Overall: ${sc.overall}/100  Grade: ${sc.grade}`);
  out.push('');
  for (const d of sc.dimensions) {
    out.push(`  ${d.name.padEnd(22)} ${String(d.score).padStart(3)}  ${bar(d.score)}  (${Math.round(d.weight * 100)}%)`);
    for (const s of d.signals) out.push(`    · ${s}`);
  }
  out.push('');
  out.push('Badges:');
  out.push(`  Harness Score: ${sc.badges.score}`);
  out.push(`  MCP Risk:      ${sc.badges.mcpRisk}`);
  out.push(`  Release Ready: ${yn(sc.badges.releaseReady)}`);
  out.push(`  Tests Detected:${yn(sc.badges.testsDetected)}`);
  out.push(`  SBOM:          ${yn(sc.badges.sbom)}`);
  out.push(`  Witness Signed:${yn(sc.badges.witnessSigned)}`);
  out.push('');
  out.push(`Verdict: ${sc.grade} (exit ${sc.exitCode})`);
  return out;
}

// --- sanitisation (ADR-031) ------------------------------------------------

const SECRET_RE = /(secret|token|key|password|passphrase)/i;

// GH #4 (HIGH-2): redact by KEY name AND by VALUE shape (redact.ts — single source of truth, #7).
function sanitise(v: unknown): unknown {
  return redactSecretsDeep(v, { keyRe: SECRET_RE, replacement: '[REDACTED]' });
}

// --- dispatch --------------------------------------------------------------

function usage(): string[] {
  return [
    'Usage: harness score <path> [--out <file>] [--json] [--bundle]',
    '',
    '  5-dimension scorecard for a generated harness. 0–100, grade A/B/C/F.',
    '  Dimensions: Repo understanding (25%) · Agent usefulness (25%) ·',
    '             MCP safety (20%) · Test coverage (15%) · Publish readiness (15%).',
    '',
    '  --out <file>   Write the badges JSON to <file>.',
    '  --json         Emit the badges JSON to stdout instead of text.',
    '  --bundle       Emit the full scorecard as an ADR-031 schema-1 envelope.',
  ];
}

export async function scoreCmd(args: string[]): Promise<SubcommandResult> {
  const bundle = args.includes('--bundle');
  const json = args.includes('--json');
  let outPath: string | null = null;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--out') {
      outPath = args[++i] ?? null;
      if (!outPath) {
        const err = { schema: 1 as const, error: 'missing-out-path', exitCode: 2 };
        return { code: 2, lines: [bundle || json ? JSON.stringify(err, null, 2) : '--out requires a file path'] };
      }
    } else if (a === '--bundle' || a === '--json') {
      /* handled */
    } else if (a === '--help' || a === '-h') {
      return { code: 0, lines: usage() };
    } else if (a && !a.startsWith('--')) {
      positional.push(a);
    } else if (a) {
      const err = { schema: 1 as const, error: `unknown-flag-${a.replace(/^--?/, '')}`, exitCode: 2 };
      return { code: 2, lines: [bundle || json ? JSON.stringify(err, null, 2) : `Unknown flag: ${a}`] };
    }
  }

  if (positional.length === 0) {
    return { code: 2, lines: usage() };
  }

  const dir = resolve(positional[0]!);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    const generatedAt = new Date().toISOString();
    const err = { schema: 1 as const, generatedAt, error: 'not-a-directory', dir, exitCode: 2 };
    if (bundle || json) return { code: 2, lines: [JSON.stringify(err, null, 2)] };
    return { code: 2, lines: [`harness score: not a directory: ${dir}`] };
  }

  const sc = buildScorecard(dir);
  // #15 — carry the schema discriminator on the badge output so a consumer can detect this shape at
  // the DATA layer. `harness score` and `metaharness score` are DIFFERENT operations with different
  // JSON shapes; an unmarked badge blob was silently mis-parsed as the `metaharness score` scorecard
  // (every field defaulting to 0). The metaharness scorecard uses numeric `schema: 1`; this string id
  // is unambiguously distinct so downstream code can refuse the wrong shape instead of guessing.
  //
  // `grade`/`exitCode` are included alongside the badges (not just implied by the process exit code)
  // because the badge JSON is a packed artifact a downstream consumer may store or forward on its own
  // — without these, a High-mcpRisk-but-capped-grade harness has no authoritative field in this shape
  // distinguishing it from an uncapped one; a consumer reading only the badge blob would have to
  // re-derive the promotion verdict itself, or miss the cap entirely.
  const badgeOutput = { schema: HARNESS_SCORE_SCHEMA, grade: sc.grade, exitCode: sc.exitCode, ...sc.badges };

  if (outPath) {
    try {
      writeFileSync(resolve(outPath), JSON.stringify(badgeOutput, null, 2) + '\n', 'utf-8');
    } catch (e) {
      const err = { schema: 1 as const, error: 'out-write-failed', detail: String(e), exitCode: 2 };
      return { code: 2, lines: [bundle || json ? JSON.stringify(err, null, 2) : `harness score: failed to write --out: ${String(e)}`] };
    }
  }

  if (bundle) {
    return { code: sc.exitCode, lines: [JSON.stringify(sanitise(sc), null, 2)] };
  }
  if (json) {
    return { code: sc.exitCode, lines: [JSON.stringify(badgeOutput, null, 2)] };
  }
  return { code: sc.exitCode, lines: formatScorecard(sc) };
}
