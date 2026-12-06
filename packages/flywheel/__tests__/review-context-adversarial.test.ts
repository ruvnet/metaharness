import { describe, expect, it } from 'vitest';

import { prepareIndependentReviewPacket, verifyIndependentReviewPacket } from '../src/index.js';
import {
  FAMILIES,
  buildAdversarialCase,
  buildCleanCase,
  makeRng,
  // @ts-expect-error — plain .mjs fixtures shared with scripts/benchmark-review-context.mjs; no types.
} from '../scripts/review-context-fixtures.mjs';

// Small CI-sized companion to scripts/benchmark-review-context.mjs, which runs the full
// ADR-317 "benchmark contract" (5 seeds x 10,000 cases). This test runs the same 6 named
// adversarial families plus clean traffic at a scale vitest can run on every commit, so a
// future regression is caught without waiting for a nightly Dream Cycle to run the full
// benchmark by hand. Case generation lives in review-context-fixtures.mjs so the two never drift.

describe('independent review packet — seeded adversarial sweep (ADR-317 benchmark contract, CI scale)', () => {
  const seeds = [0x9e3779b1, 0x1b873593];
  const cleanPerSeed = 150;
  const perFamilyPerSeed = 25;

  for (const seed of seeds) {
    it(`seed ${seed}: zero false acceptance, zero false denial, deterministic digests`, () => {
      const rng = makeRng(seed);
      let falseDenial = 0;
      let nondeterministic = 0;

      for (let i = 0; i < cleanPerSeed; i += 1) {
        const testCase = buildCleanCase(rng, prepareIndependentReviewPacket);
        if (!testCase.digestDeterministic) nondeterministic += 1;
        const verdict = verifyIndependentReviewPacket(testCase.packet, testCase.expectation, testCase.verifyAt);
        if (!verdict.ok) falseDenial += 1;
      }
      expect(falseDenial).toBe(0);
      expect(nondeterministic).toBe(0);

      for (const family of FAMILIES as string[]) {
        let falseAcceptance = 0;
        for (let i = 0; i < perFamilyPerSeed; i += 1) {
          const testCase = buildAdversarialCase(family, rng, prepareIndependentReviewPacket);
          const verdict = verifyIndependentReviewPacket(testCase.packet, testCase.expectation, testCase.verifyAt);
          if (verdict.ok) falseAcceptance += 1;
        }
        expect.soft(falseAcceptance, `family ${family} must have zero false acceptance`).toBe(0);
      }
    });
  }
});
