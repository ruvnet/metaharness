// SPDX-License-Identifier: MIT
//
// Tier-2 agent sandbox (ADR-106). Executes a variant's REAL surface code by
// spawning `tier2-driver.js` in an ISOLATED child `node` process (so the child
// can import the variant's `.ts` surfaces). Isolation:
//
//   - Node permission model (`--permission`): filesystem READ limited to the
//     driver file and the variant directory; NO filesystem write, child
//     process, worker, native addon or WASI grants. The permission model has
//     NO network scope on Node 22-24 and is not a sandbox, so it is only the
//     second layer.
//   - OS-enforced network denial (tier2-os-isolation.ts): the whole child runs
//     under bubblewrap (Linux) or sandbox-exec (macOS) with no network, no
//     loopback, no unix sockets and, on Linux, an allowlist-only filesystem. The
//     launcher is VERIFIED by running it before the first use. Where it cannot
//     be established (e.g. Windows, no bwrap) Tier-2 is refused.
//   - `--disallow-code-generation-from-strings`: eval / Function-constructor
//     style code construction throws.
//   - `--max-old-space-size` heap cap; wall-clock timeout with SIGKILL.
//   - shell-free (`execFile`), env-scrubbed (only identifiers), cwd = variant dir.
//   - the driver re-verifies its own confinement and strips ambient globals
//     before importing any variant module.
//
// If the runtime cannot provide this isolation (no permission model, no type
// stripping), Tier-2 execution is REFUSED (exit 99, blockedActions set) — it
// never falls back to running a variant unconfined. The gate (`inspectVariant`) runs FIRST, exactly like the
// 'real' sandbox (`sandbox.ts`) and the LLM-agent sandbox
// (`llm-agent-sandbox.ts`): a disqualified variant's surface files are never
// imported/executed by `tier2-driver.js`.
//
// Requires Node ≥ 22 (`--experimental-strip-types` + `--permission`). A child
// error is a clean "unsolved" trace rather than a crash of the loop.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join as joinPath, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inspectVariant } from './safety.js';
import { probeOsIsolation, startCanary } from './tier2-os-isolation.js';
import type { HarnessVariant, RunTrace } from './types.js';

const execFileAsync = promisify(execFile);
const DISQUALIFIED_EXIT_CODE = 99;
/**
 * `execFileAsync` below is called with `killSignal: TIER2_KILL_SIGNAL`, so
 * (unlike `sandbox.ts`/`llm-agent-sandbox.ts`, which rely on Node's default
 * SIGTERM) a real wall-clock timeout here surfaces as `signal === 'SIGKILL'`.
 * Kept as one named constant — not a literal repeated at both the spawn call
 * and the error classifier below — specifically so a future edit to the kill
 * signal cannot silently desync the two the way the 2026-12-11 OS-isolation
 * rewrite (#577) desynced `timedOut` detection from this file entirely
 * (fixed 2026-12-07 #563, silently dropped by that rewrite, re-fixed here).
 */
const TIER2_KILL_SIGNAL = 'SIGKILL';

/**
 * Classify a `execFileAsync` rejection as a real wall-clock timeout or not.
 * Pure and dependency-free on purpose: it needs no child process, no OS
 * network sandbox (bubblewrap/sandbox-exec) and no isolated driver, so it
 * stays testable — and therefore keeps failing loudly on a regression — in
 * every environment, including CI/sandboxes where `probeOsIsolation()` can
 * never succeed and the full `spawnIsolatedDriver` e2e paths are skipped.
 */
export function timedOutFromSpawnError(e: unknown): boolean {
  const err = e as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null | undefined;
  return !!err && err.killed === true && err.signal === TIER2_KILL_SIGNAL;
}

/**
 * Resolve the compiled driver. From `dist/tier2-sandbox.js` the sibling
 * `./tier2-driver.js` exists; when this module runs from `src/` (tests/dev via a
 * TS loader), fall back to the built `../dist/tier2-driver.js`. The driver must
 * be compiled (`npm run build`) for the 'agent' sandbox to run.
 */
function resolveDriver(): string {
  const sibling = fileURLToPath(new URL('./tier2-driver.js', import.meta.url));
  if (existsSync(sibling)) return sibling;
  return fileURLToPath(new URL('../dist/tier2-driver.js', import.meta.url));
}
const DRIVER = resolveDriver();

/** A Tier-2 agent task: locate `buggyFile` among `files` and persist past `failAttempts`. */
export interface AgentTask {
  id: string;
  prompt: string;
  files: string[];
  buggyFile: string;
  classification: 'transient' | 'repairable' | 'unknown';
  failAttempts: number;
  backoffMs: number;
  difficulty: 1 | 2 | 3 | 4 | 5;
}

/**
 * Default agent suite. The buggy file `src/<a>_<b>.ts` is preceded by `before`
 * distractors `src/<a>_<b>_<i>.ts` that share its EXACT two terms — so the real
 * contextBuilder gives them all the same overlap score and falls back to input
 * order. The buggy file therefore sits at rank `before`, surviving into the
 * returned window only if the contextBuilder's `.slice(0, N)` window is wider
 * than that. Solving thus depends on the REAL contextBuilder window/ranking,
 * plus retry persistence ('transient' lets decideRetry continue to maxAttempts).
 */
function buggyAfter(a: string, b: string, before: number): { prompt: string; files: string[]; buggyFile: string } {
  const buggyFile = `src/${a}_${b}.ts`;
  const files = [
    ...Array.from({ length: before }, (_, i) => `src/${a}_${b}_${i}.ts`),
    buggyFile,
  ];
  return { prompt: `fix ${a} ${b}`, files, buggyFile };
}
export const DEFAULT_AGENT_TASKS: readonly AgentTask[] = [
  { id: 'a-easy', ...buggyAfter('auth', 'token', 0), classification: 'transient', failAttempts: 0, backoffMs: 20, difficulty: 1 },
  { id: 'a-mid', ...buggyAfter('cache', 'key', 35), classification: 'transient', failAttempts: 1, backoffMs: 30, difficulty: 3 },
  { id: 'a-hard', ...buggyAfter('retry', 'budget', 60), classification: 'transient', failAttempts: 2, backoffMs: 40, difficulty: 5 },
];

interface DriverOut {
  solved: boolean;
  attemptsUsed: number;
  durationMs: number;
  log: string;
  refused?: boolean;
  reason?: string;
}

/** Default heap cap (MiB) for the isolated Tier-2 child. */
export const TIER2_MAX_OLD_SPACE_MB = 256;

/**
 * The permission-model flag this runtime supports, or a reason it cannot
 * isolate Tier-2 execution. Exported for tests and diagnostics.
 */
export function tier2IsolationSupport(
  flags: ReadonlySet<string> = process.allowedNodeEnvironmentFlags,
): { ok: true; permissionFlag: string } | { ok: false; reason: string } {
  const permissionFlag = flags.has('--permission')
    ? '--permission'
    : flags.has('--experimental-permission')
      ? '--experimental-permission'
      : undefined;
  if (!permissionFlag) return { ok: false, reason: `Node ${process.versions.node} has no permission model` };
  if (!flags.has('--experimental-strip-types')) {
    return { ok: false, reason: `Node ${process.versions.node} cannot strip TypeScript types` };
  }
  return { ok: true, permissionFlag };
}

/** Result of one isolated driver run. */
export type IsolatedDriverResult =
  | { kind: 'ok'; out: DriverOut }
  | { kind: 'refused'; reason: string }
  | { kind: 'error'; reason: string; timedOut: boolean };

/**
 * Spawn the Tier-2 driver for `variantDir` in the isolated child process. This
 * does NOT run the static gate — callers must (`runVariantTaskAgent` does). It
 * is exported so the isolation layer can be tested on its own.
 */
export async function spawnIsolatedDriver(
  variantDir: string,
  task: Omit<AgentTask, 'id' | 'difficulty'> & Partial<Pick<AgentTask, 'id' | 'difficulty'>>,
  opts: {
    timeoutMs?: number;
    maxOldSpaceMb?: number;
    env?: NodeJS.ProcessEnv;
    /** Override the runtime's flag set (tests / diagnostics). */
    nodeFlags?: ReadonlySet<string>;
    /** Tests only: behave as if no OS network isolation could be established. */
    simulateOsIsolationUnavailable?: boolean;
  } = {},
): Promise<IsolatedDriverResult> {
  const support = tier2IsolationSupport(opts.nodeFlags);
  if (!support.ok) return { kind: 'refused', reason: `isolation unavailable: ${support.reason}` };
  if (!existsSync(DRIVER)) return { kind: 'refused', reason: 'isolation unavailable: tier2 driver not built' };

  // OS-enforced network denial is mandatory. No variant code is imported, and no
  // node process is even started, unless the launcher is VERIFIED to work here.
  const os = opts.simulateOsIsolationUnavailable
    ? ({ ok: false, reason: 'OS network isolation unavailable: simulated' } as const)
    : await probeOsIsolation();
  if (!os.ok) return { kind: 'refused', reason: `isolation unavailable: ${os.reason}` };

  let dir: string;
  let driverSrc: string;
  let nodePath: string;
  try {
    dir = realpathSync(resolvePath(variantDir));
    driverSrc = realpathSync(DRIVER);
    nodePath = realpathSync(process.execPath);
  } catch {
    return { kind: 'error', reason: 'variant directory unresolvable', timedOut: false };
  }
  // A comma would split an --allow-fs-read list on some Node versions.
  if (dir.includes(',') || driverSrc.includes(',')) {
    return { kind: 'refused', reason: 'isolation unavailable: path contains a comma' };
  }

  // The runner is copied into a disposable scratch directory as a standalone
  // ES module (.mjs), so the sandbox only needs that one file, not its package.
  const scratch = await mkdtemp(joinPath(tmpdir(), 'darwin-t2-'));
  const canary = await startCanary();
  try {
    let scratchReal: string;
    try {
      scratchReal = realpathSync(scratch);
    } catch {
      return { kind: 'error', reason: 'scratch directory unresolvable', timedOut: false };
    }
    const driver = joinPath(scratchReal, 'tier2-driver.mjs');
    if (driver.includes(',')) return { kind: 'refused', reason: 'isolation unavailable: path contains a comma' };
    copyFileSync(driverSrc, driver);

    const nonce = `@@T2-${randomBytes(12).toString('hex')}@@`;
    const maxOld = Math.max(32, Math.floor(opts.maxOldSpaceMb ?? TIER2_MAX_OLD_SPACE_MB));
    const nodeArgs = [
      support.permissionFlag,
      `--allow-fs-read=${driver}`,
      `--allow-fs-read=${dir}`,
      '--disallow-code-generation-from-strings',
      `--max-old-space-size=${maxOld}`,
      '--experimental-strip-types',
      '--no-warnings',
      driver,
      dir,
      JSON.stringify(task),
      nonce,
      String(canary.port),
      canary.socketPath,
    ];
    const { command, args } = os.wrap({ nodePath, nodeArgs, readOnlyPaths: [driver, dir], cwd: dir });
    try {
      const { stdout } = await execFileAsync(command, args, {
        timeout: opts.timeoutMs ?? 10_000,
        killSignal: TIER2_KILL_SIGNAL,
        env: opts.env ?? {},
        cwd: dir,
        maxBuffer: 1 << 20,
        windowsHide: true,
      });
      // Defence in depth: if anything reached the parent-owned canaries, the
      // sandbox did not hold and the result cannot be trusted.
      if (canary.hits() > 0) return { kind: 'refused', reason: 'isolation unavailable: network canary was reached' };
      const line = stdout.split('\n').reverse().find((l) => l.startsWith(nonce));
      if (!line) return { kind: 'error', reason: 'driver produced no result', timedOut: false };
      const out = JSON.parse(line.slice(nonce.length)) as DriverOut;
      if (out.refused) return { kind: 'refused', reason: out.reason ?? 'isolation unavailable' };
      return { kind: 'ok', out };
    } catch (e) {
      if (canary.hits() > 0) return { kind: 'refused', reason: 'isolation unavailable: network canary was reached' };
      return {
        kind: 'error',
        reason: `child error: ${(e as Error).message}`.slice(0, 200),
        timedOut: timedOutFromSpawnError(e),
      };
    }
  } finally {
    await canary.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Run ONE agent task against a variant by executing its real surface code.
 *
 * The ADR-071 safety gate runs first: if `inspectVariant` reports any
 * findings, `tier2-driver.js` never imports/executes the variant's surface
 * files, and a disqualified trace (exitCode 99, mirroring `sandbox.ts` and
 * `llm-agent-sandbox.ts`) is returned instead.
 */
export async function runVariantTaskAgent(
  variant: HarnessVariant,
  task: AgentTask,
  timeoutMs = 10_000,
): Promise<RunTrace> {
  // ── Gate first: a disqualified variant never has its surface code run. ──
  const findings = await inspectVariant(variant.dir);
  if (findings.length > 0) {
    return {
      variantId: variant.id,
      taskId: task.id,
      startedAt: '1970-01-01T00:00:00.000Z',
      finishedAt: '1970-01-01T00:00:00.000Z',
      exitCode: DISQUALIFIED_EXIT_CODE,
      stdout: '',
      stderr: findings.join('\n'),
      durationMs: 0,
      timedOut: false,
      blockedActions: findings,
    };
  }

  // The child gets no PATH and no inherited variables — only identifiers.
  const scrubbedEnv: NodeJS.ProcessEnv = {
    METAHARNESS_VARIANT: variant.id,
    METAHARNESS_TASK: task.id,
  };
  const res = await spawnIsolatedDriver(variant.dir, task, { timeoutMs, env: scrubbedEnv });

  // ── Refuse rather than run unconfined. ──
  if (res.kind === 'refused') {
    return {
      variantId: variant.id,
      taskId: task.id,
      startedAt: '1970-01-01T00:00:00.000Z',
      finishedAt: '1970-01-01T00:00:00.000Z',
      exitCode: DISQUALIFIED_EXIT_CODE,
      stdout: '',
      stderr: res.reason,
      durationMs: 0,
      timedOut: false,
      blockedActions: [`tier2 ${res.reason}`],
    };
  }

  // A child failure is an unsolved task, not a safety block.
  const out: DriverOut = res.kind === 'ok'
    ? res.out
    : { solved: false, attemptsUsed: 0, durationMs: 0, log: res.reason };
  // The real signal, not a hardcoded `false`: a genuine wall-clock timeout of
  // a mutated variant must be distinguishable from any other child-process
  // failure (OOM, isolation refusal, malformed output) for the 4 downstream
  // consumers that branch on it (evolve.ts, mutator.ts, phenotype.ts, scorer.ts).
  const timedOut = res.kind === 'error' && res.timedOut;
  const blocked = false;
  const startedAt = '1970-01-01T00:00:00.000Z';
  return {
    variantId: variant.id,
    taskId: task.id,
    startedAt,
    finishedAt: new Date(out.durationMs).toISOString(),
    exitCode: out.solved ? 0 : 1,
    stdout: out.log,
    stderr: out.solved ? '' : `task ${task.id} unsolved (${out.attemptsUsed} attempts)`,
    durationMs: out.durationMs,
    timedOut,
    blockedActions: blocked ? ['tier2 child blocked'] : [],
  };
}

/** Run a variant against the agent suite (defaults to DEFAULT_AGENT_TASKS). */
export async function runVariantTasksAgent(
  variant: HarnessVariant,
  tasks: readonly AgentTask[] = DEFAULT_AGENT_TASKS,
  timeoutMs = 10_000,
): Promise<RunTrace[]> {
  const traces: RunTrace[] = [];
  for (const task of tasks) traces.push(await runVariantTaskAgent(variant, task, timeoutMs));
  return traces;
}
