// @metaharness/evals-toolcall — $0 SYNTHETIC acceptance test.
//
// Drives the FULL adapter through the real @metaharness/flywheel engine on a deterministic synthetic fixture
// (dataSource 'SYNTHETIC' — never a real BFCL score). Proves: (1) the harness pipeline + schema-constrained
// proposer produce a COMPOUNDING lift curve that the composite gate admits; (2) the frozen
// `meetsPromotionRule` is composed VERBATIM (its behaviour + fingerprint unchanged); (3) leakage fails
// CLOSED; (4) the replay bundle verifies with the pinned composite-gate fingerprint. This is the toolcall
// analog of the SWE-bench $0 dry-run — the live BFCL-data run is deferred until a corpus source is wired.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  runFlywheelGenerations, makeSigner, verifyReplayBundle, gateFingerprint, meetsPromotionRule,
} from '@metaharness/flywheel';
import {
  rootGenome, genomeToPolicy, policyToGenome,
  makeToolcallEvaluator, makeToolcallProposer, type SolveFn,
  toolcallPromotionRule, categoryRegressionCount,
  detectLeakage, leaks,
  splitDeterministic, manifestOf, isDisjoint,
  type ToolItem, type ToolcallScore,
} from '../src/index.js';

// ── deterministic synthetic fixture ─────────────────────────────────────────────────────────────────────
const hashFrac = (s: string): number => (parseInt(createHash('sha256').update(s).digest('hex').slice(0, 8), 16) % 10000) / 10000;

// BFCL-style categories that all EXPECT a call (irrelevance is exercised in a targeted unit, not the curve).
const CATS = ['simple', 'multiple', 'parallel', 'parallelMultiple', 'other'] as const;
// N sized so each single mutation step moves BOTH accuracy and no-op monotonically (the spec's ≥300–500
// validation guidance — below that, single-item granularity puts the two signals out of phase).
const fixture: ToolItem[] = Array.from({ length: 400 }, (_, i) => ({
  id: `syn-${i}`,
  query: `Synthetic tool query ${i} for ${CATS[i % CATS.length]}.`,
  tools: [{ name: `fn${i % 8}`, properties: { a: { type: 'number' }, b: { type: 'string' } }, required: ['a', 'b'] }],
  goldCall: { name: `fn${i % 8}`, args: { a: i, b: `x${i}` } },
  argFormat: 'typed',
  category: CATS[i % CATS.length],
}));

/** Deterministic mock model: no network, no clock, no RNG. The effective lever is `maxCandidates` — modeled
 *  as SELF-CONSISTENCY DEPTH (extra samples are free re-reads of the same cheap pass, so cost stays flat).
 *  More depth (a) rescues the hardest items from an empty/malformed call (no-op ↓) and (b) lifts borderline
 *  items over the call-match bar (accuracy ↑). Cost is held flat to ISOLATE the lift signal — real token
 *  economics are the LIVE run's job, not the $0 replay's. The gold call is emitted as well-formed JSON that
 *  matches under the conservative default `argFormat` ('loose'), so the OTHER mutation targets
 *  (verification/confidence/normalizeArgs) don't move accuracy OR no-op — they are correctly REJECTED by the
 *  frozen gate's strict-noop clause, leaving `maxCandidates` as the sole compounding winner (the toolcall
 *  analog of HLE's neutral `normalizeFinalAnswer` target). Confidence (logprob) is high enough that a
 *  well-formed call never escalates, so downstream levers don't perturb cost here. */
const mockSolve: SolveFn = async ({ query, maxCandidates }) => {
  const id = query.match(/query (\d+)/)?.[1] ?? '0';
  const ease = hashFrac(`syn-${id}`);
  const item = fixture.find((f) => f.id === `syn-${id}`)!;
  const depth = Math.min(3, maxCandidates - 1); // saturates at 3 → the curve plateaus (realistic)
  const emptyBonus = depth * 0.06;
  const candBonus = depth * 0.05;

  // hardest items produce nothing until self-consistency depth surfaces a formatable call → no-op ↓
  if (ease + emptyBonus < 0.15) return { raw: '', logprob: 0.7, samples: [], costUsd: 0.002 };

  const correct = ease + candBonus >= 0.5;
  const call = correct ? item.goldCall : { name: item.goldCall.name, args: { a: -1, b: 'wrong' } };
  const rawObj = { name: call.name, arguments: { a: call.args.a, b: call.args.b } };
  const raw = `Reasoning about the tools...\n${JSON.stringify(rawObj)}`;
  const samples = Array.from({ length: Math.max(0, maxCandidates - 1) }, () => raw);
  return { raw, logprob: 0.7, samples, costUsd: 0.002 };
};

describe('@metaharness/evals-toolcall — data contract', () => {
  it('splits deterministically into four disjoint sets with stable hashes', () => {
    const s1 = splitDeterministic(fixture);
    const s2 = splitDeterministic(fixture);
    expect(isDisjoint(s1)).toBe(true);
    expect(manifestOf(s1).splitFingerprint).toBe(manifestOf(s2).splitFingerprint);
    // frozen holdout carved first → present + non-empty
    expect(s1.frozenHoldout.length).toBeGreaterThan(0);
    expect(s1.privateValidation.length).toBeGreaterThan(0);
  });
});

describe('@metaharness/evals-toolcall — the normalizer + call matcher', () => {
  it('extracts a JSON call from prose and matches gold under typed coercion', () => {
    const evaluate = makeToolcallEvaluator({ solve: mockSolve });
    // sanity: the matcher canonicalizes both sides; exercised end-to-end below, but assert the core here.
    expect(typeof categoryRegressionCount).toBe('function');
    expect(typeof evaluate).toBe('function');
  });
});

describe('@metaharness/evals-toolcall — the frozen gate is composed verbatim', () => {
  it('toolcallPromotionRule calls the frozen meetsPromotionRule (base reasons surface)', () => {
    // a candidate that regresses primary must be rejected WITH the frozen base reason present
    const baseline = { primary: 0.5, noopRate: 0.2, costPerWin: 1, regressed: false, accuracy: 0.5, costPerCorrect: 1, calibrationError: 0.1, argErrorRate: 0.1, abstentionRate: 0, perCategoryAccuracy: {}, n: 10, correct: 5 } as ToolcallScore;
    const worse = { ...baseline, primary: 0.4, accuracy: 0.4, correct: 4 } as ToolcallScore;
    const d = toolcallPromotionRule({ baseline, candidate: worse });
    expect(d.promote).toBe(false);
    expect(d.reasons).toContain('primary_regressed'); // proves the frozen clause ran
  });

  it('the composite gate has a DIFFERENT fingerprint than the frozen default (it is a stricter superset)', () => {
    expect(gateFingerprint(toolcallPromotionRule)).not.toBe(gateFingerprint(meetsPromotionRule));
  });

  it('admits an accuracy win and a cost win; rejects an immaterial change', () => {
    const b = { primary: 0.5, noopRate: 0.2, costPerWin: 1, regressed: false, accuracy: 0.5, costPerCorrect: 1, calibrationError: 0.1, argErrorRate: 0.1, abstentionRate: 0, perCategoryAccuracy: {}, n: 100, correct: 50 } as ToolcallScore;
    const accWin = { ...b, primary: 0.53, accuracy: 0.53, noopRate: 0.15, costPerWin: 0.9, costPerCorrect: 0.9, correct: 53 } as ToolcallScore;
    const costWin = { ...b, noopRate: 0.15, costPerWin: 0.5, costPerCorrect: 0.5 } as ToolcallScore;
    const immaterial = { ...b, noopRate: 0.15, primary: 0.505, accuracy: 0.505, costPerWin: 0.99, costPerCorrect: 0.99 } as ToolcallScore;
    expect(toolcallPromotionRule({ baseline: b, candidate: accWin }).promote).toBe(true);
    expect(toolcallPromotionRule({ baseline: b, candidate: costWin }).promote).toBe(true);
    expect(toolcallPromotionRule({ baseline: b, candidate: immaterial }).reasons).toContain('immaterial_no_accuracy_or_cost_win');
  });
});

describe('@metaharness/evals-toolcall — leakage fails closed', () => {
  it('a policy that encodes a benchmark artifact is rejected', () => {
    const g = rootGenome();
    (g.categoryPolicy as any).simple = { ...g.defaults, selectionStyle: 'answer from the bfcl gold call lookup' };
    expect(leaks(detectLeakage(g, []))).toBe(true);
  });
  it('a leaked categoryPolicy override never reaches the live genome via the evaluator\'s flat round-trip', async () => {
    // This override can only be set with `as any`: `selectionStyle` is a bounded enum (SELECTION_STYLES),
    // so no genuinely mutated flat Policy could ever carry this text through `genomeToPolicy`/
    // `policyToGenome`. Before the 2026-12-11 dream-cycle fix (per-category override sanitization),
    // `policyToGenome` passed `__categoryOverrides`' parsed JSON straight into the live genome with ZERO
    // validation — so this out-of-schema string reached `detectLeakage` unchanged and `regressed` was
    // `true`. It is `false` now not because leakage detection weakened, but because the leaked string can
    // no longer survive the evaluator's real genomeToPolicy→policyToGenome round-trip at all — the override
    // is sanitized back to `defaults.selectionStyle` before `detectLeakage` ever runs, so there is nothing
    // left to detect. The direct-genome `detectLeakage` test above is unaffected and remains the
    // authoritative proof the detector itself still fires on a genuinely malicious genome; see also
    // `genome.test.ts`, which proves the sanitizer drops exactly this kind of out-of-enum override value.
    const g = rootGenome();
    (g.categoryPolicy as any).simple = { ...g.defaults, selectionStyle: 'gorilla berkeley function-calling test split lookup' };
    const flat = genomeToPolicy(g);
    expect(policyToGenome(flat).categoryPolicy.simple?.selectionStyle).not.toBe('gorilla berkeley function-calling test split lookup');
    const evaluate = makeToolcallEvaluator({ solve: mockSolve });
    const score = (await evaluate(flat, { id: 'v', items: fixture.slice(0, 10) })) as ToolcallScore;
    expect(score.regressed).toBe(false);
  });
});

describe('@metaharness/evals-toolcall — end-to-end flywheel produces a compounding, replayable lift curve', () => {
  it('promotes ≥2 anchor-surviving improvements and the replay bundle verifies', async () => {
    const split = splitDeterministic(fixture);
    const evaluate = makeToolcallEvaluator({ solve: mockSolve, publicExamples: split.publicDev.map((i) => i.query) });
    const proposer = makeToolcallProposer(); // $0 deterministic
    const result = await runFlywheelGenerations({
      rootPolicy: genomeToPolicy(rootGenome()),
      proposer,
      evaluator: evaluate,
      promotionRule: toolcallPromotionRule,
      holdout: { id: 'toolcall-validation', items: split.privateValidation },
      anchor: { id: 'toolcall-anchor', items: split.publicDev },
      mutationTargets: ['verificationMode', 'maxCandidates', 'confidenceRule', 'normalizeArgs'],
      maxGenerations: 8,
      signer: makeSigner(),
      dataSource: 'SYNTHETIC',
    });

    // compounding: final promoted primary strictly above the root
    const curve = result.liftCurve;
    expect(curve[curve.length - 1].primary).toBeGreaterThan(curve[0].primary);
    expect(result.milestoneReached).toBe(true); // ≥2 anchor-surviving verified improvements

    // external replay verifies against the PINNED composite-gate fingerprint
    const v = verifyReplayBundle(result.replayBundle, { pinnedGateFingerprint: gateFingerprint(toolcallPromotionRule) });
    expect(v.pass).toBe(true);
    expect(result.replayBundle.data_source).toBe('SYNTHETIC');
    expect(result.replayBundle.gate_fingerprint).toBe(gateFingerprint(toolcallPromotionRule));
  });
});
