// @metaharness/evals-extract — non-finite extra-axis hardening for the composite extract promotion gate.
//
// `extractPromotionRule` composes the flywheel's frozen `meetsPromotionRule` with extract-specific extras
// (materiality, schema-error rate, calibration, per-doc-type regressions). Those extras compared raw
// `>`/`>=` fields with no finiteness guard: NaN silently fails every `>` comparison (so a corrupted
// "worsened" axis never blocks a promotion) and a mismatched-sign Infinity can silently satisfy a `>=` win
// check (so a corrupted accuracy can manufacture a win). This is the same defect class the flywheel base
// gate's own `isValidScore` already closes — these composite extras never got it (disclosed
// 2026-10-26 / 2026-10-31).
import { describe, it, expect } from 'vitest';
import type { PromotionEvidence, Score } from '@metaharness/flywheel';
import { extractPromotionRule, docTypeRegressionCount } from '../src/gate.js';
import type { ExtractScore } from '../src/score.js';

function validBaseline(): ExtractScore {
  return {
    primary: 0.70, noopRate: 0.10, costPerWin: 1.0, regressed: false,
    accuracy: 0.70, costPerCorrect: 1.0, calibrationError: 0.05, schemaErrorRate: 0.05,
    abstentionRate: 0.05, perDocTypeAccuracy: { invoice: 0.8 }, n: 100, correct: 70,
  };
}
function winningCandidate(): ExtractScore {
  return {
    primary: 0.75, noopRate: 0.05, costPerWin: 0.9, regressed: false,
    accuracy: 0.75, costPerCorrect: 0.9, calibrationError: 0.04, schemaErrorRate: 0.04,
    abstentionRate: 0.03, perDocTypeAccuracy: { invoice: 0.85 }, n: 100, correct: 75,
  };
}

describe('extractPromotionRule — non-finite extra-axis hardening', () => {
  it('promotes a fully valid, materially-winning candidate (unchanged happy path)', () => {
    const evidence = { baseline: validBaseline(), candidate: winningCandidate() } as PromotionEvidence;
    expect(extractPromotionRule(evidence).promote).toBe(true);
  });

  it('rejects when candidate.schemaErrorRate is NaN instead of silently passing the `>` comparison', () => {
    const c: ExtractScore = { ...winningCandidate(), schemaErrorRate: NaN };
    const d = extractPromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('schema_error_worsened');
  });

  it('rejects when candidate.calibrationError is NaN', () => {
    const c: ExtractScore = { ...winningCandidate(), calibrationError: NaN };
    const d = extractPromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('calibration_worsened');
  });

  it('rejects an Infinity candidate accuracy rather than treating it as a free materiality win', () => {
    const c: ExtractScore = { ...winningCandidate(), accuracy: Infinity };
    const d = extractPromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('non_finite_extra_axis_evidence');
  });

  it('rejects a -Infinity baseline accuracy the same way', () => {
    const b: ExtractScore = { ...validBaseline(), accuracy: -Infinity };
    const d = extractPromotionRule({ baseline: b, candidate: winningCandidate() } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('non_finite_extra_axis_evidence');
  });

  it('docTypeRegressionCount counts a non-finite per-doc-type candidate value as a regression, not a silent pass', () => {
    const b = validBaseline();
    const c: ExtractScore = { ...winningCandidate(), perDocTypeAccuracy: { invoice: NaN } };
    expect(docTypeRegressionCount(b, c)).toBe(1);
  });

  it('a plain Score with no extract extras still only runs the frozen base gate (existing escape hatch unchanged)', () => {
    const plain: Score = { primary: 0.9, noopRate: 0.01, costPerWin: 0.5, regressed: false };
    const d = extractPromotionRule({ baseline: plain, candidate: { ...plain, primary: 0.95, noopRate: 0.0 } } as PromotionEvidence);
    expect(d.reasons).not.toContain('non_finite_extra_axis_evidence');
  });
});
