// SPDX-License-Identifier: MIT
// Shared probe for the Tier-2 tests. Tier-2 now needs a VERIFIED OS network
// sandbox (bubblewrap / sandbox-exec). Where one cannot be created the tests
// that execute variant code are skipped, UNLESS the environment says it is
// required (CI sets METAHARNESS_REQUIRE_TIER2_ISOLATION=1 on Linux and macOS):
// then `tier2-os-required.test.ts` fails instead of letting the suite go green
// with the isolation never exercised.
import { probeOsIsolation } from '../../src/tier2-os-isolation.js';

export const osIsolation = await probeOsIsolation();
export const REQUIRE_OS_ISOLATION = process.env.METAHARNESS_REQUIRE_TIER2_ISOLATION === '1';
