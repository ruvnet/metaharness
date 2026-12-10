// SPDX-License-Identifier: MIT
//
// `harness genome <repo>` — 18th subcommand (iter 110). The "strongest next
// commit" per the user's roadmap. Produces a 7-section readiness scorecard
// for a LOCAL repo, ON TOP of analyze-repo's archetype scoring.
//
// LOCAL-only, deterministic, never executes repo code. Same invariant as
// analyze-repo — we inherit the inventory/profile/plan pipeline so the
// no-exec contract is enforced once, not twice.
//
// Modes:
//   - default: human-readable 7-section text report
//   - --json: emits ONLY the 6-field genome scorecard the user named
//   - --out <path>: writes the scorecard JSON to a file (text still goes to stdout)
//   - --bundle: ADR-031 schema-1 envelope of the full report (for support tickets)
//
// Verdict + exit code:
//   - 'ready'      (0) — publish_readiness >= 0.75 && risk_score < 0.35
//   - 'needs-work' (1) — somewhere in between
//   - 'blocked'    (2) — risk_score >= 0.7

import { existsSync, statSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { inventory, analyzeFiles, recommendPlan, type RepoProfile, type HarnessPlan } from './analyze-repo.js';
import { redactSecretsDeep } from './redact.js';
import { scanMcp } from './mcp-scan.js';
import {
  resolveAgentTopology,
  scoreMcpRisk,
  scoreTestConfidence,
  scorePublishReadiness,
  classifyRepoType,
  type McpSurface,
  type McpRisk,
} from './genome-scorers.js';

export type SubcommandResult = { code: number; lines: string[] };

// The 6-field scorecard shape the user named in the roadmap.
export interface Genome {
  repo_type: string;
  agent_topology: string[];
  risk_score: number;
  mcp_surface: McpSurface;
  test_confidence: number;
  publish_readiness: number;
}

export interface GenomeReport {
  schema: 1;
  generatedAt: string;
  dir: string;
  profile: RepoProfile;
  plan: HarnessPlan;
  genome: Genome;
  verdict: 'ready' | 'needs-work' | 'blocked';
  exitCode: 0 | 1 | 2;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

// Dream Cycle 2026-12-10 (generator-genome). `scoreMcpRisk` is deliberately
// pure (genome-scorers.ts) and scores only `plan.policy` — the policy
// MetaHarness is about to RECOMMEND. It never sees a real, already-existing
// `.claude/settings.json` that a target repo may already have on disk. A
// repo a human already pointed Claude Code at (or a previously-scaffolded
// harness being re-analyzed) can carry a live wildcard tool grant or an
// unrestricted shell allow-rule — `scanMcp()` (shared with `score.ts` and
// `threat-model.ts`) already detects exactly this via
// `.claude/settings.json`'s `permissions.allow`, but `harness genome` never
// called it, so a repo with a genuinely dangerous standing grant could still
// be classified `local_default_deny` purely because the FUTURE plan looks
// safe. Matches OWASP's MCP02:2025 "Privilege Escalation via Scope Creep"
// category and mirrors the identical escalation already shipped in
// `score.ts::scoreMcpSafety` (#501/#502, 2026-11-13) — same 3 finding ids,
// same escalate-never-downgrade rule, same `.claude/settings.json`-only
// scope (deliberately not `scan.worst` wholesale, for the same reason
// #502's comment gives: several other scanMcp() findings are driven by
// policy fields or an absent settings.json this function doesn't otherwise
// score, and escalating on those would flag real harnesses for gaps
// unrelated to this bug).
//
// Disclosed, not fixed here: `buildGenomeReport`'s risk blend gives MCP
// risk only a 0.3 weight, so a strong publish/test score can still keep a
// `local_permissive`-escalated repo's overall `risk_score` under the 0.35
// 'ready' cutoff — the verdict itself isn't capped the way `score.ts`'s
// grade is (#336/#337). The still-open PR #560 ("genome.ts verdict masks
// worst-reachable MCP risk") already targets exactly that masking, for the
// hypothetical-plan case; not duplicated here — once it merges, this
// escalated `mcp.surface`/`mcp.numeric` feeds its cap for free.
function escalateMcpRiskFromDisk(dir: string, mcp: McpRisk): McpRisk {
  const scan = scanMcp(dir);
  const hasHigh = scan.findings.some((f) => f.id === 'wildcard-tool-perm' || f.id === 'unrestricted-bash-allow');
  const hasMedium = scan.findings.some((f) => f.id === 'risky-bash-allow');
  if (hasHigh && mcp.numeric < 0.45) {
    // Escalate-never-downgrade: only overwrite `surface` when the plan's own
    // surface was lower-risk than 'local_permissive' to begin with ('off' or
    // 'local_default_deny', numeric < 0.45). A plan already at 'remote'
    // (numeric 0.6) must keep ITS OWN, higher-risk label — relabeling it
    // down to 'local_permissive' because a disk scan also found a wildcard
    // grant would be a downgrade in disguise, exactly the failure mode this
    // candidate exists to close everywhere else.
    return { surface: 'local_permissive', numeric: 0.45 };
  }
  if (hasMedium && mcp.numeric < 0.3) {
    return { surface: mcp.surface, numeric: 0.3 };
  }
  return mcp;
}

export function buildGenomeReport(dir: string, generatedAt: string = new Date().toISOString()): GenomeReport {
  const profile = analyzeFiles(basename(dir), inventory(dir));
  const plan = recommendPlan(profile);
  const topology = resolveAgentTopology(profile, plan);
  const mcp = escalateMcpRiskFromDisk(dir, scoreMcpRisk(profile, plan));
  const testConf = scoreTestConfidence(profile);
  const publish = scorePublishReadiness(profile, plan);
  // risk = weighted blend: most of the signal comes from publish-readiness
  // (the inverse) and MCP surface; tests bend the curve a little.
  const risk = round3(0.5 * (1 - publish) + 0.3 * mcp.numeric + 0.2 * (1 - testConf));
  const genome: Genome = {
    repo_type: classifyRepoType(profile),
    agent_topology: topology,
    risk_score: risk,
    mcp_surface: mcp.surface,
    test_confidence: round2(testConf),
    publish_readiness: round2(publish),
  };
  let verdict: 'ready' | 'needs-work' | 'blocked';
  let exitCode: 0 | 1 | 2;
  if (risk >= 0.7) {
    verdict = 'blocked';
    exitCode = 2;
  } else if (publish >= 0.75 && risk < 0.35) {
    verdict = 'ready';
    exitCode = 0;
  } else {
    verdict = 'needs-work';
    exitCode = 1;
  }
  return { schema: 1, generatedAt, dir, profile, plan, genome, verdict, exitCode };
}

// --- formatting ------------------------------------------------------------

function pct(x: number): string {
  return `${Math.round(x * 100)}%`;
}

function verdictLine(v: GenomeReport['verdict']): string {
  switch (v) {
    case 'ready':
      return 'READY — this repo is in shape to scaffold a harness for';
    case 'needs-work':
      return 'NEEDS WORK — harness will scaffold; expect some manual cleanup';
    case 'blocked':
      return 'BLOCKED — fix the high-risk signals before scaffolding';
  }
}

export function formatGenomeReport(r: GenomeReport): string[] {
  const out: string[] = [];
  out.push(`harness genome — ${r.dir}`);
  out.push('');

  // 1. Repo profile
  out.push('1. Repo profile');
  out.push(`   type:              ${r.genome.repo_type}`);
  out.push(`   languages:         ${r.profile.languages.join(', ') || '(none detected)'}`);
  out.push(`   build:             ${r.profile.buildCommands.join(', ') || '(none detected)'}`);
  out.push(`   test:              ${r.profile.testCommands.join(', ') || '(none detected)'}`);
  out.push(`   ci:                ${r.profile.hasCi ? 'present' : 'none'}`);
  out.push(`   mcp signals:       ${r.profile.hasMcp ? 'present' : 'none'}`);
  out.push('');

  // 2. Agent topology
  out.push('2. Agent topology');
  out.push(`   recommended:       ${r.genome.agent_topology.join(', ')}`);
  out.push('');

  // 3. MCP risk model
  out.push('3. MCP risk model');
  out.push(`   surface:           ${r.genome.mcp_surface}`);
  // Mirrors `r.genome.mcp_surface` exactly (same escalateMcpRiskFromDisk
  // call `buildGenomeReport` used) — recomputing via bare `scoreMcpRisk`
  // here would silently disagree with it whenever disk escalation fired,
  // the same "text report vs. machine-readable report drift" bug class
  // this candidate otherwise closes.
  out.push(`   numeric risk:      ${pct(escalateMcpRiskFromDisk(r.dir, scoreMcpRisk(r.profile, r.plan)).numeric)}`);
  out.push(`   policy:            ${r.plan.riskProfile}`);
  out.push('');

  // 4. Test confidence
  out.push('4. Test confidence');
  out.push(`   score:             ${pct(r.genome.test_confidence)}`);
  out.push(`   signals:           ${r.profile.testCommands.length} test command(s), ci ${r.profile.hasCi ? 'yes' : 'no'}`);
  out.push('');

  // 5. Release readiness
  out.push('5. Release readiness');
  out.push(`   score:             ${pct(r.genome.publish_readiness)}`);
  out.push(`   buildable:         ${r.profile.buildCommands.length > 0 ? 'yes' : 'no'}`);
  out.push(`   testable:          ${r.profile.testCommands.length > 0 ? 'yes' : 'no'}`);
  out.push(`   ci wired:          ${r.profile.hasCi ? 'yes' : 'no'}`);
  out.push('');

  // 6. Recommended harness plan
  out.push('6. Recommended harness plan');
  out.push(`   template:          ${r.plan.template}`);
  out.push(`   archetype:         ${r.plan.archetypeId} (confidence ${pct(r.plan.confidence)})`);
  out.push(`   hosts:             ${r.plan.hosts.join(', ')}`);
  out.push(`   agents:            ${r.plan.agents.join(', ') || '(none)'}`);
  out.push(`   skills:            ${r.plan.skills.join(', ') || '(none)'}`);
  out.push('');

  // 7. Scorecard
  out.push('7. Scorecard');
  out.push(`   risk score:        ${pct(r.genome.risk_score)}`);
  out.push(`   publish readiness: ${pct(r.genome.publish_readiness)}`);
  out.push(`   test confidence:   ${pct(r.genome.test_confidence)}`);
  out.push('');

  out.push(`Verdict: ${verdictLine(r.verdict)} (exit ${r.exitCode})`);
  out.push(`Scaffold it: npx metaharness ${r.plan.name} --template ${r.plan.template}`);
  return out;
}

// --- sanitisation (ADR-031) ------------------------------------------------

const SECRET_RE = /(secret|token|key|password|passphrase)/i;

// GH #4 (HIGH-2): redact by KEY name AND by VALUE shape (redact.ts — single source of truth, #7).
function sanitiseValue(v: unknown): unknown {
  return redactSecretsDeep(v, { keyRe: SECRET_RE, replacement: '[REDACTED]' });
}

// --- dispatch --------------------------------------------------------------

function usage(): string[] {
  return [
    'Usage: harness genome <path> [--out <file>] [--json] [--bundle]',
    '',
    '  Produces a 7-section readiness scorecard for a LOCAL repo.',
    '  Defaults to human-readable text.',
    '',
    '  --out <file>   Write the 6-field genome JSON to <file>.',
    '  --json         Emit the 6-field genome JSON to stdout (instead of text).',
    '  --bundle       Emit the full report as an ADR-031 schema-1 envelope.',
  ];
}

export async function genomeCmd(args: string[]): Promise<SubcommandResult> {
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
    return { code: 2, lines: [`harness genome: not a directory: ${dir}`] };
  }

  const report = buildGenomeReport(dir);

  if (outPath) {
    try {
      writeFileSync(resolve(outPath), JSON.stringify(report.genome, null, 2) + '\n', 'utf-8');
    } catch (e) {
      const err = { schema: 1 as const, error: 'out-write-failed', detail: String(e), exitCode: 2 };
      return { code: 2, lines: [bundle || json ? JSON.stringify(err, null, 2) : `harness genome: failed to write --out: ${String(e)}`] };
    }
  }

  if (bundle) {
    const sanitised = sanitiseValue({ ...report, exitCode: report.exitCode });
    return { code: report.exitCode, lines: [JSON.stringify(sanitised, null, 2)] };
  }
  if (json) {
    return { code: report.exitCode, lines: [JSON.stringify(report.genome, null, 2)] };
  }
  return { code: report.exitCode, lines: formatGenomeReport(report) };
}
