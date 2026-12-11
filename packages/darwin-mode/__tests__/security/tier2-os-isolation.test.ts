// SPDX-License-Identifier: MIT
// The OS-isolation probe must report "unsupported" for anything that does not
// actually block the network, instead of trusting that a launcher exists.
import { describe, expect, it } from 'vitest';
import { unverifiedOsIsolation, verifyOsIsolation, type OsIsolation } from '../../src/tier2-os-isolation.js';

describe('Tier-2 OS isolation probe', () => {
  it('rejects a launcher that runs node but does NOT block the network', async () => {
    const leaky: OsIsolation = {
      ok: true,
      backend: 'bwrap',
      wrap: ({ nodePath, nodeArgs }) => ({ command: nodePath, args: nodeArgs }),
    };
    const res = await verifyOsIsolation(leaky);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/did not block the network/);
  });

  it('rejects a launcher that cannot start', async () => {
    const broken: OsIsolation = {
      ok: true,
      backend: 'bwrap',
      wrap: ({ nodeArgs }) => ({ command: '/nonexistent/launcher', args: nodeArgs }),
    };
    const res = await verifyOsIsolation(broken);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/could not start/);
  });

  it('is unsupported on Windows and unknown platforms', () => {
    for (const p of ['win32', 'freebsd', 'aix'] as const) {
      const r = unverifiedOsIsolation(p);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain(p);
    }
  });

  it('passes through an unsupported candidate unchanged', async () => {
    const r = await verifyOsIsolation({ ok: false, reason: 'nope' });
    expect(r).toEqual({ ok: false, reason: 'nope' });
  });
});
