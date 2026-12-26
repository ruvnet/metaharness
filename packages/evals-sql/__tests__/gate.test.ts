// @metaharness/evals-sql — non-finite extra-axis hardening for the composite SQL promotion gate.
//
// `sqlPromotionRule` composes the flywheel's frozen `meetsPromotionRule` with SQL-specific extras
// (materiality, invalid-SQL rate, calibration, per-type regressions). Those extras compared raw `>`/`>=`
// fields with no finiteness guard: NaN silently fails every `>` comparison (so a corrupted "worsened" axis
// never blocks a promotion) and a mismatched-sign Infinity can silently satisfy a `>=` win check (so a
// corrupted accuracy can manufacture a win). This is the same defect class the flywheel base gate's own
// `isValidScore` already closes — these composite extras never got it (disclosed 2026-10-26 / 2026-10-31).
import { describe, it, expect } from 'vitest';
import type { PromotionEvidence, Score } from '@metaharness/flywheel';
import { sqlPromotionRule, typeRegressionCount } from '../src/gate.js';
import type { SqlScore } from '../src/score.js';

function validBaseline(): SqlScore {
  return {
    primary: 0.70, noopRate: 0.10, costPerWin: 1.0, regressed: false,
    accuracy: 0.70, costPerCorrect: 1.0, calibrationError: 0.05, invalidSqlRate: 0.05,
    abstentionRate: 0.05, perTypeAccuracy: { select: 0.8 }, n: 100, correct: 70,
  };
}
function winningCandidate(): SqlScore {
  return {
    primary: 0.75, noopRate: 0.05, costPerWin: 0.9, regressed: false,
    accuracy: 0.75, costPerCorrect: 0.9, calibrationError: 0.04, invalidSqlRate: 0.04,
    abstentionRate: 0.03, perTypeAccuracy: { select: 0.85 }, n: 100, correct: 75,
  };
}

describe('sqlPromotionRule — non-finite extra-axis hardening', () => {
  it('promotes a fully valid, materially-winning candidate (unchanged happy path)', () => {
    const evidence = { baseline: validBaseline(), candidate: winningCandidate() } as PromotionEvidence;
    expect(sqlPromotionRule(evidence).promote).toBe(true);
  });

  it('rejects when candidate.invalidSqlRate is NaN instead of silently passing the `>` comparison', () => {
    const c: SqlScore = { ...winningCandidate(), invalidSqlRate: NaN };
    const d = sqlPromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('invalid_sql_worsened');
  });

  it('rejects when candidate.calibrationError is NaN', () => {
    const c: SqlScore = { ...winningCandidate(), calibrationError: NaN };
    const d = sqlPromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('calibration_worsened');
  });

  it('rejects an Infinity candidate accuracy rather than treating it as a free materiality win', () => {
    const c: SqlScore = { ...winningCandidate(), accuracy: Infinity };
    const d = sqlPromotionRule({ baseline: validBaseline(), candidate: c } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('non_finite_extra_axis_evidence');
  });

  it('rejects a -Infinity baseline accuracy the same way', () => {
    const b: SqlScore = { ...validBaseline(), accuracy: -Infinity };
    const d = sqlPromotionRule({ baseline: b, candidate: winningCandidate() } as PromotionEvidence);
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('non_finite_extra_axis_evidence');
  });

  it('typeRegressionCount counts a non-finite per-type candidate value as a regression, not a silent pass', () => {
    const b = validBaseline();
    const c: SqlScore = { ...winningCandidate(), perTypeAccuracy: { select: NaN } };
    expect(typeRegressionCount(b, c)).toBe(1);
  });

  it('a plain Score with no SQL extras still only runs the frozen base gate (existing escape hatch unchanged)', () => {
    const plain: Score = { primary: 0.9, noopRate: 0.01, costPerWin: 0.5, regressed: false };
    const d = sqlPromotionRule({ baseline: plain, candidate: { ...plain, primary: 0.95, noopRate: 0.0 } } as PromotionEvidence);
    expect(d.reasons).not.toContain('non_finite_extra_axis_evidence');
  });
});
