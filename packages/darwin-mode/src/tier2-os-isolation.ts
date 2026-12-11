// SPDX-License-Identifier: MIT
//
// OS-enforced network isolation for the Tier-2 child (ADR-106).
//
// Node's permission model has no network scope on Node 22-24 and is documented
// as "not a sandbox for malicious code", so the Tier-2 child is additionally
// launched inside an OS sandbox that DENIES network access outright, including
// loopback and unix sockets:
//
//   - Linux: bubblewrap. New user, net, mount, pid and ipc namespaces. The
//     mount namespace is an ALLOWLIST: a read-only /usr, the node binary, the
//     runner and the variant directory. Host unix sockets (docker.sock, the
//     D-Bus and X11 sockets under /run, /var and /tmp) simply do not exist
//     inside it. A network namespace alone would not hide them.
//   - macOS: sandbox-exec with `(deny network*)`, which also covers unix
//     sockets.
//   - everything else (Windows, unknown): unsupported => Tier-2 is REFUSED.
//
// Support is never inferred from "the binary exists". `probeOsIsolation()` RUNS
// the launcher around a tiny node program that tries to reach a parent-owned
// loopback TCP server and a parent-owned unix socket, and only reports support
// when the launcher started, the child finished, and the parent saw ZERO
// connections. Tier-2 is refused (never run unconfined) otherwise.

import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createTcpServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

export type OsIsolationBackend = 'bwrap' | 'sandbox-exec';

export interface OsLaunchSpec {
  /** Absolute path of the node binary to run inside the sandbox. */
  nodePath: string;
  /** Arguments for node. */
  nodeArgs: string[];
  /** Files/directories made visible read-only inside the sandbox, at the same path. */
  readOnlyPaths: string[];
  /** Working directory inside the sandbox (must be one of / under `readOnlyPaths`). */
  cwd?: string;
}

export type OsIsolation =
  | { ok: true; backend: OsIsolationBackend; wrap(spec: OsLaunchSpec): { command: string; args: string[] } }
  | { ok: false; reason: string };

const BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'];
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
/** The sandbox's own scratch dir (a path INSIDE the Linux mount namespace, not a host path). */
const SANDBOX_TMP = posix.sep + 'tmp';
const MACOS_PROFILE = '(version 1)(allow default)(deny network*)';

/** Paths that Linux dynamic linking needs; all mounted read-only. */
function bwrapSystemMounts(): string[] {
  const args: string[] = ['--ro-bind', '/usr', '/usr'];
  // Merged-/usr systems expose /bin /lib /lib64 /sbin as symlinks into /usr.
  for (const [link, target] of [['/bin', 'usr/bin'], ['/sbin', 'usr/sbin'], ['/lib', 'usr/lib'], ['/lib64', 'usr/lib64']] as const) {
    if (existsSync(link)) {
      try {
        if (realpathSync(link) === `/usr/${target.slice(4)}`) args.push('--symlink', target, link);
        else args.push('--ro-bind', link, link);
      } catch { /* skip an unreadable entry */ }
    }
  }
  if (existsSync('/etc/ld.so.cache')) args.push('--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache');
  return args;
}

function bwrapWrap(bwrap: string): (spec: OsLaunchSpec) => { command: string; args: string[] } {
  return (spec) => {
    const args = [
      '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
      ...bwrapSystemMounts(),
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', SANDBOX_TMP,
    ];
    // De-duplicate; the node binary is usually already under /usr.
    const seen = new Set<string>();
    for (const p of [spec.nodePath, ...spec.readOnlyPaths]) {
      if (seen.has(p) || p.startsWith('/usr/')) continue;
      seen.add(p);
      args.push('--ro-bind', p, p);
    }
    if (spec.cwd) args.push('--chdir', spec.cwd);
    args.push('--', spec.nodePath, ...spec.nodeArgs);
    return { command: bwrap, args };
  };
}

function sandboxExecWrap(spec: OsLaunchSpec): { command: string; args: string[] } {
  return { command: SANDBOX_EXEC, args: ['-p', MACOS_PROFILE, spec.nodePath, ...spec.nodeArgs] };
}

function candidateFor(platform: NodeJS.Platform): OsIsolation {
  if (platform === 'linux') {
    const bwrap = BWRAP_CANDIDATES.find((p) => existsSync(p));
    if (!bwrap) return { ok: false, reason: 'OS network isolation unavailable: bubblewrap (bwrap) is not installed' };
    return { ok: true, backend: 'bwrap', wrap: bwrapWrap(bwrap) };
  }
  if (platform === 'darwin') {
    if (!existsSync(SANDBOX_EXEC)) return { ok: false, reason: 'OS network isolation unavailable: sandbox-exec not found' };
    return { ok: true, backend: 'sandbox-exec', wrap: sandboxExecWrap };
  }
  return { ok: false, reason: `OS network isolation unavailable on ${platform}` };
}

/** Child program for the probe: try to reach the parent's canaries, print one verdict line. */
const PROBE_SCRIPT = `
const net = require('node:net');
const targets = [{ port: Number(process.argv[1]), host: '127.0.0.1' }, { path: process.argv[2] }];
let reached = false, pending = targets.length;
const done = () => { if (--pending === 0) { process.stdout.write(reached ? 'REACHED\\n' : 'ISOLATED\\n'); process.exit(0); } };
for (const t of targets) {
  let finished = false;
  const fin = () => { if (!finished) { finished = true; done(); } };
  const s = net.connect(t);
  s.on('connect', () => { reached = true; s.destroy(); fin(); });
  s.on('error', fin);
  setTimeout(() => { s.destroy(); fin(); }, 1500).unref();
}
`;

/** A loopback TCP + unix-socket server pair that counts connections. */
export interface Canary {
  port: number;
  socketPath: string;
  hits(): number;
  close(): Promise<void>;
}

export async function startCanary(): Promise<Canary> {
  let count = 0;
  const dir = await mkdtemp(join(tmpdir(), 'darwin-canary-'));
  const socketPath = join(dir, 's');
  const tcp: Server = createTcpServer((c) => { count++; c.destroy(); });
  const unix: Server = createTcpServer((c) => { count++; c.destroy(); });
  await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', () => r()));
  let unixOk = true;
  await new Promise<void>((r) => { unix.once('error', () => { unixOk = false; r(); }); unix.listen(socketPath, () => r()); });
  const port = (tcp.address() as { port: number }).port;
  return {
    port,
    socketPath: unixOk ? socketPath : join(dir, 'unavailable'),
    hits: () => count,
    close: async () => {
      await new Promise<void>((r) => tcp.close(() => r()));
      await new Promise<void>((r) => { if (unix.listening) unix.close(() => r()); else r(); });
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function run(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, killSignal: 'SIGKILL', env: {}, windowsHide: true, maxBuffer: 1 << 16 }, (err, stdout) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ code: typeof code === 'number' ? code : 1, stdout: String(stdout ?? '') });
    });
  });
}

/**
 * Candidate backend for this platform with NO verification. Exported for tests;
 * production code must use `probeOsIsolation()`.
 */
export function unverifiedOsIsolation(platform: NodeJS.Platform = process.platform): OsIsolation {
  return candidateFor(platform);
}

/**
 * Verify, by running it, that the platform's sandbox starts node and that the
 * child cannot reach a loopback TCP server or a unix socket owned by this
 * process. Never throws. NOT cached; see `probeOsIsolation`.
 */
export async function verifyOsIsolation(candidate: OsIsolation = candidateFor(process.platform)): Promise<OsIsolation> {
  if (!candidate.ok) return candidate;
  const canary = await startCanary();
  try {
    let nodePath: string;
    try { nodePath = realpathSync(process.execPath); } catch { return { ok: false, reason: 'OS network isolation unavailable: node binary unresolvable' }; }
    const { command, args } = candidate.wrap({
      nodePath,
      nodeArgs: ['-e', PROBE_SCRIPT, String(canary.port), canary.socketPath],
      readOnlyPaths: [],
    });
    const res = await run(command, args, 15_000);
    if (canary.hits() > 0 || res.stdout.includes('REACHED')) {
      return { ok: false, reason: `OS network isolation (${candidate.backend}) did not block the network` };
    }
    if (res.code !== 0 || !res.stdout.includes('ISOLATED')) {
      return { ok: false, reason: `OS network isolation (${candidate.backend}) could not start on this host` };
    }
    return candidate;
  } finally {
    await canary.close();
  }
}

let cached: Promise<OsIsolation> | undefined;

/** Cached, verified isolation for this process. */
export function probeOsIsolation(): Promise<OsIsolation> {
  cached ??= verifyOsIsolation();
  return cached;
}

/** Forget the cached probe result (tests only). */
export function resetOsIsolationProbe(): void {
  cached = undefined;
}
