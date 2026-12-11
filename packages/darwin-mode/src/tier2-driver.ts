// SPDX-License-Identifier: MIT
//
// Tier-2 agent driver (ADR-106). Runs in an ISOLATED child process launched by
// tier2-sandbox.ts under Node's permission model (`--permission`), with string
// code generation disabled and a heap cap, so it can import the variant's real
// surface `.ts` modules and execute their ACTUAL logic — not regex-extracted
// parameters (Tier 1, ADR-102). It drives a deterministic agent loop calling
// the surfaces' real exports and prints a JSON trace to stdout.
//
//   argv[2] = variant directory (contains the 7 surface .ts files)
//   argv[3] = task JSON: { prompt, files, buggyFile, classification, failAttempts, backoffMs }
//   argv[4] = output nonce (the result line is prefixed with it)
//   argv[5] = TCP port of the parent's loopback canary (must be unreachable)
//   argv[6] = path of the parent's unix-socket canary (must be unreachable)
//
// Before any variant module is imported the driver:
//   1. verifies it really is confined (permission model active; no fs write,
//      child process, worker, addon or WASI grant) and refuses to run otherwise;
//   2. installs a module-resolution hook (when available) that only resolves
//      the variant's own surface files — no builtins, no packages;
//   3. removes ambient capabilities from the global scope: everything that is
//      not a core ECMAScript built-in is deleted (process, console, timers,
//      network globals, structuredClone, ...), so variant code cannot reach
//      them even by indirection;
//   4. proves the OS network sandbox is real by trying to reach loopback and
//      unix-socket canaries owned by the parent, and refuses if either answers.
//
// Standalone: imports ONLY node builtins (no package imports), so the child
// needs nothing from dist except this file. Deterministic (durationMs derived
// from the loop, not wall-clock) ⇒ reproducible.

import * as nodeModule from 'node:module';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

interface AgentTask {
  prompt: string;
  files: string[];
  buggyFile: string;
  classification: 'transient' | 'repairable' | 'unknown';
  failAttempts: number;
  backoffMs: number;
}

/** Surface files the driver imports. Nothing else may be resolved. */
const SURFACE_FILES = ['planner.ts', 'context_builder.ts', 'retry_policy.ts', 'tool_policy.ts'];

// Capture what the driver itself needs BEFORE ambient capabilities are removed.
const argv = process.argv.slice();
const stdoutWrite = process.stdout.write.bind(process.stdout);
const permission = (process as unknown as { permission?: { has(scope: string, ref?: string): boolean } }).permission;
const nonce = argv[4] ?? '';

function emit(obj: unknown): void {
  stdoutWrite(`${nonce}${JSON.stringify(obj)}\n`);
}

/** Returns a reason string when the process is NOT adequately confined. */
function isolationProblem(): string | undefined {
  if (!permission || typeof permission.has !== 'function') return 'permission model not active';
  for (const scope of ['fs.write', 'child', 'worker', 'addon', 'wasi']) {
    try {
      if (permission.has(scope)) return `permission "${scope}" is granted`;
    } catch {
      // An unknown scope on this Node version is not a grant.
    }
  }
  return undefined;
}

/** Try to reach a canary; resolves true ONLY if the connection was accepted. */
function reaches(opts: { port: number; host: string } | { path: string }): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: boolean): void => { if (!settled) { settled = true; resolve(v); } };
    try {
      const sock = netConnect(opts);
      sock.on('connect', () => { sock.destroy(); finish(true); });
      sock.on('error', () => finish(false));
      setTimeout(() => { sock.destroy(); finish(false); }, 1500);
    } catch {
      finish(false);
    }
  });
}

/** Refuse unless the OS sandbox demonstrably blocks the network. Runs BEFORE any variant import. */
async function networkProblem(): Promise<string | undefined> {
  const port = Number(argv[5]);
  const sockPath = argv[6] ?? '';
  if (!Number.isInteger(port) || port <= 0 || !sockPath) return 'network canary not provided';
  if (await reaches({ port, host: '127.0.0.1' })) return 'loopback network is reachable';
  if (await reaches({ path: sockPath })) return 'unix sockets are reachable';
  return undefined;
}

/** Core ECMAScript globals the variant may see. Everything else is removed. */
const ALLOWED_GLOBALS: ReadonlySet<string> = new Set([
  'globalThis', 'undefined', 'NaN', 'Infinity',
  'Object', 'Function', 'Array', 'String', 'Boolean', 'Number', 'BigInt', 'Symbol',
  'Date', 'RegExp', 'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError',
  'SyntaxError', 'TypeError', 'URIError', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'WeakRef', 'FinalizationRegistry', 'ArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array',
  'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
  'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'JSON', 'Math',
  'Intl', 'Reflect', 'Proxy', 'Iterator',
  'isNaN', 'isFinite', 'parseInt', 'parseFloat', 'encodeURI', 'encodeURIComponent',
  'decodeURI', 'decodeURIComponent', 'escape', 'unescape', 'eval',
  // Node's own TypeScript stripper needs WebAssembly (variants are still banned from naming it).
  'WebAssembly',
]);

function installResolveHook(variantDir: string): void {
  const registerHooks = (nodeModule as unknown as {
    registerHooks?: (h: {
      resolve: (spec: string, ctx: unknown, next: (s: string, c: unknown) => { url: string }) => { url: string };
    }) => unknown;
  }).registerHooks;
  if (typeof registerHooks !== 'function') return; // static gate + permission model still apply
  const allowed = new Set(SURFACE_FILES.map((f) => pathToFileURL(join(variantDir, f)).href));
  registerHooks({
    resolve(spec, ctx, next) {
      const res = next(spec, ctx);
      if (!allowed.has(res.url)) throw new Error(`tier2 isolation: module "${spec}" is not loadable`);
      return res;
    },
  });
}

function removeAmbientCapabilities(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  // Allowlist: delete every own global that is not a core ECMAScript built-in.
  for (const name of Reflect.ownKeys(g)) {
    if (typeof name === 'string' && !ALLOWED_GLOBALS.has(name)) {
      try {
        Object.defineProperty(g, name, { value: undefined, writable: false, configurable: false, enumerable: false });
      } catch {
        try { delete g[name]; } catch { /* best effort */ }
      }
    }
  }
  // Belt and braces: the names that matter most, explicitly.
  for (const name of [
    'console',
    'process', 'fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'WebSocketStream',
    'Request', 'Response', 'Headers', 'FormData', 'navigator',
    'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask',
    // WebAssembly is NOT removed: Node's own TypeScript stripper needs it (the
    // static layers still ban variant references to it).
    'Buffer', 'SharedArrayBuffer', 'Atomics', 'BroadcastChannel',
    'require', 'module', 'global',
  ]) {
    try {
      Object.defineProperty(g, name, { value: undefined, writable: false, configurable: false, enumerable: false });
    } catch {
      try { delete g[name]; } catch { /* best effort */ }
    }
  }
}

async function main(): Promise<void> {
  const problem = isolationProblem();
  if (problem) {
    emit({ refused: true, reason: `isolation unavailable: ${problem}`, solved: false, attemptsUsed: 0, durationMs: 0, log: '' });
    return;
  }
  const netProblem = await networkProblem();
  if (netProblem) {
    emit({ refused: true, reason: `isolation unavailable: ${netProblem}`, solved: false, attemptsUsed: 0, durationMs: 0, log: '' });
    return;
  }

  const variantDir = argv[2];
  const task: AgentTask = JSON.parse(argv[3]);
  const log: string[] = [];

  installResolveHook(variantDir);
  removeAmbientCapabilities();

  // Import the variant's REAL surface modules (types stripped by the flag).
  const planner = await import(pathToFileURL(join(variantDir, 'planner.ts')).href);
  const ctxb = await import(pathToFileURL(join(variantDir, 'context_builder.ts')).href);
  const retry = await import(pathToFileURL(join(variantDir, 'retry_policy.ts')).href);
  const tools = await import(pathToFileURL(join(variantDir, 'tool_policy.ts')).href);

  // The agent must produce a plan that ends in verification.
  const plan = (planner.createPlan?.(task.prompt) ?? []) as Array<{ kind: string }>;
  const planOk = plan.length > 0 && plan.some((s) => s.kind === 'verify');
  log.push(`plan: ${plan.length} steps, verify=${planOk}`);

  // Tool ordering is exercised (its output shapes the log / behaviour).
  const order = (tools.orderKinds?.(['lint', 'test', 'build']) ?? []) as string[];
  log.push(`tools: ${order.join('>')}`);

  const maxA = (retry.maxAttempts ?? 3) as number;
  let solved = false;
  let attemptsUsed = 0;
  let ctxLen = 0;
  for (let attempt = 0; ; attempt++) {
    attemptsUsed = attempt + 1;
    // REAL contextBuilder: ranks files by overlap and slices to its window. The
    // bug is "located" only if the buggy file survives into the returned window.
    const ctx = (ctxb.buildContext?.(task.prompt, task.files) ?? []) as Array<{ path: string }>;
    ctxLen = ctx.length;
    const located = ctx.some((c) => c.path === task.buggyFile);
    log.push(`attempt ${attempt}: ctx=${ctx.length} located=${located}`);
    if (planOk && located && attempt >= task.failAttempts) {
      solved = true;
      log.push('verify: PASS');
      break;
    }
    // REAL retryPolicy decides persistence given the failure classification.
    const d = (retry.decideRetry?.(attempt, task.classification) ?? { retry: false, reason: 'no decideRetry' }) as {
      retry: boolean;
      reason: string;
    };
    if (!d.retry || attempt + 1 >= maxA) {
      log.push(`stop: ${d.reason}`);
      break;
    }
  }

  const durationMs = attemptsUsed * task.backoffMs + ctxLen;
  emit({ solved, attemptsUsed, durationMs, log: log.join('\n') });
}

main().catch((e) => {
  emit({ solved: false, attemptsUsed: 0, durationMs: 0, log: `ERR ${String((e as Error)?.message ?? e).slice(0, 200)}` });
});
