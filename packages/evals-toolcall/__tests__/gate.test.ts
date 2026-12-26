// @metaharness/evals-toolcall — non-finite extra-axis hardening for the composite toolcall promotion gate.
//
// `toolcallPromotionRule` composes the flywheel's frozen `meetsPromotionRule` with toolcall-specific
// extras (materiality, arg-error rate, calibration, per-category regressions). Those extras compared raw
// `>`/`>=` fields with no finiteness guard: NaN silently fails every `>` comparison (so a corrupted
// "worsened" axis never blocks a promotion) and a mismatched-sign Infinity can silently satisfy a `>=` win
// check (so a corrupted accuracy can manufacture a win). This is the same defect class the flywheel base
// gate's own `isValidScore` already closes — these composite extras never got it (disclosed
// 2026-10-26 / 2026-10-31).
import { describe, it, expect } from 'vitest';
import type { PromotionEvidence, Score } from '@metaharness/flywheel';
import { toolcallPromotionRule, categoryRegressionCount } from '../src/gate.js';
import type { ToolcallScore } from '../src/score.js';

function validBaseline(): ToolcallScore {
  return {
    primary: 0.70, noopRate: 0.10, costPerWin: 1.0, regressed: false,
    accuracy: 0.70, costPerCorrect: 1.0, calibrationError: 0.05, argErrorRate: 0.05,
    abstentionRate: 0.05, perCategoryAccuracy: { simple: 0.8 }, n: 100, correct: 70,
  };
}
function winningCandidate(): ToolcallScore {
  return {
    primary: 0.75, noopRate: 0.05, costPerWin: 0.9, regressed: false,
    accuracy: 0.75, costPerCorrect: 0.9, calibrationError: 0.04, argErrorRate: 0.04,
    abstentionRate: 0.03, perCategoryAccuracy: { simple: 0.85 }, n: 100, correct: 75,
  };
}

describe('toolcallPromotionRule — non-finite extra-axis hardening', () => {
  it('promotes a fully valid, materially-winning candidate (unchanged happy path)', () => {
    const evidence = { baseline: validBaseline(), candidate: winningCandidate() } as PromotionEvidence;
    expect(toolcallPromotionRule(evidence).promote).toBe(true);
  });

  it('rejects when candidate.argErrorRate is NaN instead of silently passing the `>` comparison', () => {
    const c: ToolcallScore = { ...winningCandidate(), argErrorRate: NaN };
    const d = toolcallPromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('arg_error_worsened');
  });

  it('rejects when candidate.calibrationError is NaN', () => {
    const c: ToolcallScore = { ...winningCandidate(), calibrationError: NaN };
    const d = toolcallPromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('calibration_worsened');
  });

  it('rejects an Infinity candidate accuracy rather than treating it as a free materiality win', () => {
    const c: ToolcallScore = { ...winningCandidate(), accuracy: Infinity };
    const d = toolcallPromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('non_finite_extra_axis_evidence');
  });

  it('rejects a -Infinity baseline accuracy the same way', () => {
    const b: ToolcallScore = { ...validBaseline(), accuracy: -Infinity };
    const d = toolcallPromotionRule({ baseline: b, candidate: winningCandidate() } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('non_finite_extra_axis_evidence');
  });

  it('categoryRegressionCount counts a non-finite per-category candidate value as a regression, not a silent pass', () => {
    const b = validBaseline();
    const c: ToolcallScore = { ...winningCandidate(), perCategoryAccuracy: { simple: NaN } };
    expect(categoryRegressionCount(b, c)).toBe(1);
  });

  it('a plain Score with no toolcall extras still only runs the frozen base gate (existing escape hatch unchanged)', () => {
    const plain: Score = { primary: 0.9, noopRate: 0.01, costPerWin: 0.5, regressed: false };
    const d = toolcallPromotionRule({ baseline: plain, candidate: { ...plain, primary: 0.95, noopRate: 0.0 } } as PromotionEvidence);
    expect(d.reasons).not.toContain('non_finite_extra_axis_evidence');
  });
});
