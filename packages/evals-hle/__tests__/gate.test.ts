// @metaharness/evals-hle — non-finite extra-axis hardening for the composite HLE promotion gate.
//
// `hlePromotionRule` composes the flywheel's frozen `meetsPromotionRule` with HLE-specific extras
// (materiality, format-error rate, calibration, per-subject regressions). Those extras compared raw
// `>`/`>=` fields with no finiteness guard: NaN silently fails every `>` comparison (so a corrupted
// "worsened" axis never blocks a promotion) and a mismatched-sign Infinity can silently satisfy a `>=` win
// check (so a corrupted accuracy can manufacture a win). This is the same defect class the flywheel base
// gate's own `isValidScore` already closes — these composite extras never got it (disclosed
// 2026-10-26 / 2026-10-31).
import { describe, it, expect } from 'vitest';
import type { PromotionEvidence, Score } from '@metaharness/flywheel';
import { hlePromotionRule, subjectRegressionCount } from '../src/gate.js';
import type { HleScore } from '../src/score.js';

function validBaseline(): HleScore {
  return {
    primary: 0.40, noopRate: 0.10, costPerWin: 1.0, regressed: false,
    accuracy: 0.40, costPerCorrect: 1.0, calibrationError: 0.05, formatErrorRate: 0.05,
    abstentionRate: 0.05, perSubjectAccuracy: { math: 0.5 }, n: 100, correct: 40,
  };
}
function winningCandidate(): HleScore {
  return {
    primary: 0.45, noopRate: 0.05, costPerWin: 0.9, regressed: false,
    accuracy: 0.45, costPerCorrect: 0.9, calibrationError: 0.04, formatErrorRate: 0.04,
    abstentionRate: 0.03, perSubjectAccuracy: { math: 0.55 }, n: 100, correct: 45,
  };
}

describe('hlePromotionRule — non-finite extra-axis hardening', () => {
  it('promotes a fully valid, materially-winning candidate (unchanged happy path)', () => {
    const evidence = { baseline: validBaseline(), candidate: winningCandidate() } as PromotionEvidence;
    expect(hlePromotionRule(evidence).promote).toBe(true);
  });

  it('rejects when candidate.formatErrorRate is NaN instead of silently passing the `>` comparison', () => {
    const c: HleScore = { ...winningCandidate(), formatErrorRate: NaN };
    const d = hlePromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('format_error_worsened');
  });

  it('rejects when candidate.calibrationError is NaN', () => {
    const c: HleScore = { ...winningCandidate(), calibrationError: NaN };
    const d = hlePromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('calibration_worsened');
  });

  it('rejects an Infinity candidate accuracy rather than treating it as a free materiality win', () => {
    const c: HleScore = { ...winningCandidate(), accuracy: Infinity };
    const d = hlePromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('non_finite_extra_axis_evidence');
  });

  it('rejects a -Infinity baseline accuracy the same way', () => {
    const b: HleScore = { ...validBaseline(), accuracy: -Infinity };
    const d = hlePromotionRule({ baseline: b, candidate: winningCandidate() } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('non_finite_extra_axis_evidence');
  });

  it('subjectRegressionCount counts a non-finite per-subject candidate value as a regression, not a silent pass', () => {
    const b = validBaseline();
    const c: HleScore = { ...winningCandidate(), perSubjectAccuracy: { math: NaN } };
    expect(subjectRegressionCount(b, c)).toBe(1);
  });

  it('a plain Score with no HLE extras still only runs the frozen base gate (existing escape hatch unchanged)', () => {
    const plain: Score = { primary: 0.9, noopRate: 0.01, costPerWin: 0.5, regressed: false };
    const d = hlePromotionRule({ baseline: plain, candidate: { ...plain, primary: 0.95, noopRate: 0.0 } } as PromotionEvidence);
    expect(d.reasons).not.toContain('non_finite_extra_axis_evidence');
  });
});
