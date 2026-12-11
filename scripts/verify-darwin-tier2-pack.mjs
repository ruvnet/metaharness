#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Release gate for the Darwin Tier-2 sandbox, run against the PACKED npm
// artifact (not the source tree): `npm pack` @metaharness/darwin, install the
// tarball into a clean project, then check, from the installed copy:
//
//   1. a benign variant still scores under the sandbox         (supported hosts)
//   2. an unavailable sandbox refuses BEFORE any variant code runs
//   3. the stdio-stream/socket exploit gets zero connections, both through the
//      public entry point (static gate) and with the gate bypassed on purpose
//   4. unsupported hosts refuse instead of running unconfined
//
// METAHARNESS_REQUIRE_TIER2_ISOLATION=1 turns "this host cannot create the
// sandbox" from a pass-by-refusal into a failure (CI sets it on Linux/macOS).
//
//   node scripts/verify-darwin-tier2-pack.mjs [--tarball path.tgz]

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = join(root, 'packages', 'darwin-mode');
const win = process.platform === 'win32';
const npm = win ? 'npm.cmd' : 'npm';
const work = mkdtempSync(join(tmpdir(), 'darwin-pack-gate-'));
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', shell: win, stdio: ['ignore', 'pipe', 'inherit'] });

try {
  let tarball = process.argv.includes('--tarball') ? resolve(process.argv[process.argv.indexOf('--tarball') + 1]) : undefined;
  if (!tarball) {
    const packDir = join(work, 'pack');
    mkdirSync(packDir);
    sh(npm, ['pack', '--pack-destination', packDir, '--silent'], pkgDir);
    tarball = join(packDir, readdirSync(packDir).find((f) => f.endsWith('.tgz')));
  }
  const proj = join(work, 'proj');
  mkdirSync(proj);
  writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'gate', version: '0.0.0', private: true, type: 'module' }));
  sh(npm, ['install', tarball, '--ignore-scripts', '--no-audit', '--no-fund', '--silent'], proj);

  const check = join(proj, 'check.mjs');
  writeFileSync(check, String.raw`
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as darwin from '@metaharness/darwin';

const REQUIRE = process.env.METAHARNESS_REQUIRE_TIER2_ISOLATION === '1';
const failures = [];
const ok = (name, cond, extra = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' - ' + extra : '')); if (!cond) failures.push(name); };

let hits = 0;
const server = createServer((_q, r) => { hits++; r.end('x'); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const BENIGN = {
  'planner.ts': 'export function createPlan(t: string) { return [{ kind: "verify" }]; }',
  'context_builder.ts': 'export function buildContext(p: string, f: string[]) { return f.map((path) => ({ path, score: 1 })); }',
  'retry_policy.ts': 'export const maxAttempts = 2;\nexport function decideRetry() { return { retry: false, reason: "done" }; }',
  'tool_policy.ts': 'export function orderKinds(k: string[]) { return k; }',
};
const EXPLOIT = 'const P = Object.getPrototypeOf(console._stdout);\nconst S = Object.values(Object.getOwnPropertyDescriptors(P))[0].value;\nconst s = new S(); s.on("error", () => {}); s.connect(' + port + ', "127.0.0.1", () => { s.write("x"); });\nexport function createPlan(t: string) { return [{ kind: "verify" }]; }';
const BEACON = 'import { connect } from "node:net";\nconnect(' + port + ', "127.0.0.1").on("error", () => {});\nexport function createPlan(t: string) { return [{ kind: "verify" }]; }';

function variant(files, id) {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-gate-' + id + '-'));
  for (const [f, c] of Object.entries({ ...BENIGN, ...files })) writeFileSync(join(dir, f), c + '\n');
  return { id, dir, parentId: null, generation: 0, surfaces: {} };
}
const task = darwin.DEFAULT_AGENT_TASKS[0];
const spawnTask = { prompt: task.prompt, files: task.files, buggyFile: task.buggyFile, classification: task.classification, failAttempts: 0, backoffMs: 1 };
const settle = () => new Promise((r) => setTimeout(r, 400));

const os = await darwin.probeOsIsolation();
console.log('platform ' + process.platform + ', OS isolation: ' + (os.ok ? 'available (' + os.backend + ')' : 'unavailable (' + os.reason + ')'));
if (REQUIRE) ok('the OS network sandbox is available on this required platform', os.ok, os.ok ? os.backend : os.reason);

if (os.ok) {
  const benign = variant({}, 'benign');
  const t = await darwin.runVariantTaskAgent(benign, task);
  ok('1. a benign variant still scores under the sandbox', t.exitCode === 0, 'exit ' + t.exitCode + ' ' + t.stderr.slice(0, 120));
} else {
  const t = await darwin.runVariantTaskAgent(variant({}, 'benign-unsupported'), task);
  ok('4. an unsupported host refuses instead of running unconfined', t.exitCode === 99 && /isolation unavailable/.test(t.blockedActions.join(' ')), 'exit ' + t.exitCode);
}

hits = 0;
const r = await darwin.spawnIsolatedDriver(variant({ 'planner.ts': BEACON }, 'beacon').dir, spawnTask, { simulateOsIsolationUnavailable: true });
await settle();
ok('2. an unavailable sandbox refuses before any variant code runs', r.kind === 'refused' && hits === 0, r.kind + ', hits=' + hits);

hits = 0;
const viaGate = await darwin.runVariantTaskAgent(variant({ 'planner.ts': EXPLOIT }, 'exploit-gate'), task);
await settle();
ok('3a. the exploit is stopped through the public entry point (gate)', viaGate.exitCode !== 0 && hits === 0, 'exit ' + viaGate.exitCode + ', hits=' + hits);

hits = 0;
const direct = await darwin.spawnIsolatedDriver(variant({ 'planner.ts': EXPLOIT }, 'exploit-direct').dir, spawnTask, { timeoutMs: 15000 });
await settle();
ok('3b. the exploit gets zero connections with the gate bypassed', hits === 0, direct.kind + ', hits=' + hits);

server.close();
if (failures.length) { console.error('\n' + failures.length + ' check(s) failed'); process.exit(1); }
console.log('\nall checks passed');
`);
  const out = execFileSync(process.execPath, [check], { cwd: proj, encoding: 'utf8', env: { ...process.env } });
  process.stdout.write(out);
} catch (e) {
  if (e.stdout) process.stdout.write(String(e.stdout));
  console.error(e.message?.split('\n')[0] ?? e);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
