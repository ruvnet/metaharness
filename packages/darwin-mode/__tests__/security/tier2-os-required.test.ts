// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { osIsolation, REQUIRE_OS_ISOLATION } from '../helpers/tier2-os.js';

describe('Tier-2 OS network isolation is available where it is required', () => {
  it.skipIf(!REQUIRE_OS_ISOLATION)('the platform sandbox starts and blocks loopback and unix sockets', () => {
    expect(osIsolation.ok, osIsolation.ok ? '' : osIsolation.reason).toBe(true);
  });
  it.skipIf(REQUIRE_OS_ISOLATION)('reports a clear reason when it is not available', () => {
    if (!osIsolation.ok) expect(osIsolation.reason).toMatch(/isolation unavailable/);
  });
});
