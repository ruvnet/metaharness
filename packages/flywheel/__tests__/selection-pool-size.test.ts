// @metaharness/flywheel — ADR-326: winner's-curse disclosure.
//
// `runFlywheelGenerations`/`runProductionFlywheel` both pick a generation's winner as the
// highest-`primary` candidate among every candidate that individually cleared the frozen gate on the
// SAME holdout — an argmax over a same-suite comparison. Per arXiv:2610.27465 §D ("winner's curse"),
// when more than one candidate clears the gate, the winner's own reported `primaryDelta` is a max-of-N
// order statistic on the data used to pick it, and is expected to overstate its true mean delta. This
// suite proves the new `selectionPoolSize` field (types.ts) actually discloses that pool size — sealed
// into EVERY commit's signed receipt (not just the winner's, mirroring `anchorScore`'s own
// present-but-null-when-inapplicable convention), replay-verified against forgery in both directions,
// and additive over bundles signed before this field existed.
import { describe, it, expect } from 'vitest';
import {
  runFlywheelGenerations, meetsPromotionRule, gateFingerprint, makeSigner, verifyReplayBundle,
  computeLiftCurve,
  type Policy, type Suite, type Proposer, type Evaluator, type LineageCommit, type ReplayBundle, type Score,
} from '../src/index.js';

const PIN = gateFingerprint(meetsPromotionRule);

// A 4-lever adapter whose proposer/evaluator are fully symmetric across targets (identical quality
// contribution from each '#'), so in any generation where ALL untried levers still clear the gate they
// clear it IDENTICALLY — a real, reproducible multi-candidate gate-passing pool with no hand-tuned
// asymmetry, on the exact same suite the acceptance tests already use this shape for.
function makeAdapter(domain: string, holdoutDifficulties: number[], anchorDifficulties: number[]) {
  const rootPolicy: Policy = { reasoning: '', format: '', verification: '', escalation: '' };
  const suite = (id: string, diffs: number[]): Suite => ({ id: `${domain}:${id}`, items: diffs.map((d, i) => ({ id: `${domain}-${id}-${i}`, difficulty: d })) });
  const proposer: Proposer = async (base, target) => `${base.policy[target] ?? ''}#`;
  const evaluator: Evaluator = async (policy: Policy, s: Suite) => {
    const quality = Object.values(policy).join('').split('#').length - 1;
    let solved = 0;
    for (const item of s.items as Array<{ difficulty: number }>) if (quality >= item.difficulty) solved++;
    const n = Math.max(1, s.items.length);
    return { primary: solved, noopRate: (n - solved) / n, costPerWin: solved > 0 ? 1 / solved : 999, regressed: false };
  };
  return { rootPolicy, proposer, evaluator, holdout: suite('holdout', holdoutDifficulties), anchor: suite('anchor', anchorDifficulties) };
}

// An ASYMMETRIC adapter: only the `reasoning` lever's content moves the score; mutating any other
// lever is evaluated identically to baseline (same primary, same noopRate) and is therefore REJECTED
// by the real gate (`noop_rate_not_improved`) — not by construction/restriction. This proves
// "4 candidates tried, exactly 1 clears the gate" through the actual gate logic, not by only ever
// proposing 1 candidate in the first place.
function makeAsymmetricAdapter(domain: string, holdoutDifficulties: number[], anchorDifficulties: number[]) {
  const rootPolicy: Policy = { reasoning: '', format: '', verification: '', escalation: '' };
  const suite = (id: string, diffs: number[]): Suite => ({ id: `${domain}:${id}`, items: diffs.map((d, i) => ({ id: `${domain}-${id}-${i}`, difficulty: d })) });
  const proposer: Proposer = async (base, target) => `${base.policy[target] ?? ''}#`;
  const evaluator: Evaluator = async (policy: Policy) => {
    const quality = (policy.reasoning ?? '').split('#').length - 1; // only `reasoning` ever counts
    const n = 4;
    const solved = Math.min(quality, n);
    return { primary: solved, noopRate: (n - solved) / n, costPerWin: solved > 0 ? 1 / solved : 999, regressed: false };
  };
  return { rootPolicy, proposer, evaluator, holdout: suite('holdout', holdoutDifficulties), anchor: suite('anchor', anchorDifficulties) };
}

describe('selectionPoolSize — winner\'s-curse disclosure (ADR-326)', () => {
  it('a generation where multiple candidates clear the gate records selectionPoolSize > 1 on the winner; REJECTED siblings seal null, not absence', async () => {
    const a = makeAdapter('pool', [1, 2, 3, 4, 5, 6], [1, 2, 3]);
    const result = await runFlywheelGenerations({
      rootPolicy: a.rootPolicy, proposer: a.proposer, evaluator: a.evaluator, promotionRule: meetsPromotionRule,
      holdout: a.holdout, anchor: a.anchor, maxGenerations: 3, signer: makeSigner(), dataSource: 'SYNTHETIC',
    });

    const gen1 = result.replayBundle.all_commits.filter((c) => c.generation === 1);
    expect(gen1.length).toBe(4); // every one of the 4 symmetric levers was tried

    const gen1Promoted = gen1.filter((c) => c.verdict === 'PROMOTED');
    const gen1Rejected = gen1.filter((c) => c.verdict === 'REJECTED');
    expect(gen1Promoted.length).toBe(1); // exactly one winner is ever chosen, even among ties
    // The symmetric adapter gives every lever an IDENTICAL score this generation, so `rule(...)` — a
    // pure function of that score — makes the same promote/reject decision for all 4: every one of
    // them individually cleared the gate, and the winner was picked as the argmax among all 4 ties.
    expect(gen1Promoted[0]!.selectionPoolSize).toBe(4);
    // REJECTED siblings carry `null` (not absence) — mirrors `anchorScore`'s own convention, and is
    // sealed into their receipt too (checked below), unlike the field's first cut which only signed it
    // on the winner and left REJECTED commits forgeable.
    for (const r of gen1Rejected) {
      expect(r.selectionPoolSize).toBeNull();
      expect(r.receipt.payload).toHaveProperty('selectionPoolSize', null);
    }

    // The field is sealed: replay must still pass, and re-verifying the winner's receipt must bind it.
    const verdict = verifyReplayBundle(result.replayBundle, { pinnedGateFingerprint: PIN });
    expect(verdict.pass).toBe(true);
    expect(gen1Promoted[0]!.receipt.payload).toHaveProperty('selectionPoolSize', gen1Promoted[0]!.selectionPoolSize);
  });

  it('4 candidates tried, exactly 1 clears the gate (asymmetric adapter, not a mutationTargets restriction) → selectionPoolSize === 1', async () => {
    const a = makeAsymmetricAdapter('asym', [1, 2, 3], [1]);
    const result = await runFlywheelGenerations({
      rootPolicy: a.rootPolicy, proposer: a.proposer, evaluator: a.evaluator, promotionRule: meetsPromotionRule,
      holdout: a.holdout, anchor: a.anchor, maxGenerations: 1, signer: makeSigner(), dataSource: 'SYNTHETIC',
    });
    const gen1 = result.replayBundle.all_commits.filter((c) => c.generation === 1);
    expect(gen1.length).toBe(4); // all 4 levers were genuinely proposed and evaluated
    const promoted = gen1.filter((c) => c.verdict === 'PROMOTED');
    const rejected = gen1.filter((c) => c.verdict === 'REJECTED');
    expect(promoted.length).toBe(1);
    expect(rejected.length).toBe(3); // the other 3 levers don't move this evaluator's score at all
    expect(promoted[0]!.mutation!.target).toBe('reasoning'); // the only lever that could possibly win
    expect(promoted[0]!.selectionPoolSize).toBe(1); // a real pool of 1 — nothing else cleared the gate
    for (const r of rejected) expect(r.failureReasons).toContain('noop_rate_not_improved');
  });

  it('the lift curve mirrors selectionPoolSize per promoted generation (null on the root)', async () => {
    const a = makeAdapter('curve', [1, 2, 3, 4, 5, 6], [1, 2, 3]);
    const result = await runFlywheelGenerations({
      rootPolicy: a.rootPolicy, proposer: a.proposer, evaluator: a.evaluator, promotionRule: meetsPromotionRule,
      holdout: a.holdout, anchor: a.anchor, maxGenerations: 3, signer: makeSigner(), dataSource: 'SYNTHETIC',
    });
    expect(result.liftCurve[0]!.selectionPoolSize).toBeNull(); // gen-0 root: nothing was selected
    const laterPoints = result.liftCurve.slice(1);
    expect(laterPoints.length).toBeGreaterThan(0);
    for (const p of laterPoints) expect(typeof p.selectionPoolSize === 'number' || p.selectionPoolSize === null).toBe(true);
    // computeLiftCurve is pure: rebuilding from the same chain reproduces the same pool sizes.
    const chain = await result.lineage.walkToRoot(result.replayBundle.chain[0]!.id);
    const rebuilt = computeLiftCurve(chain, result.replayBundle.lift_curve[0]!.primary);
    expect(rebuilt.map((p) => p.selectionPoolSize)).toEqual(result.liftCurve.map((p) => p.selectionPoolSize));
  });

  it.each([
    ['inflating', (n: number | null) => (n ?? 1) + 97],
    ['deflating', (n: number | null) => Math.max(0, (n ?? 1) - 97)],
  ])('%s selectionPoolSize on an already-signed winning commit is caught by replay (sealedFieldsAuthentic)', async (_label, mutate) => {
    const a = makeAdapter('forge', [1, 2, 3, 4, 5, 6], [1, 2, 3]);
    const result = await runFlywheelGenerations({
      rootPolicy: a.rootPolicy, proposer: a.proposer, evaluator: a.evaluator, promotionRule: meetsPromotionRule,
      holdout: a.holdout, anchor: a.anchor, maxGenerations: 3, signer: makeSigner(), dataSource: 'SYNTHETIC',
    });
    const winnerId = result.replayBundle.chain.find((c) => c.generation === 1)!.id;
    expect(verifyReplayBundle(result.replayBundle, { pinnedGateFingerprint: PIN }).pass).toBe(true); // sanity: unforged passes

    const forged = structuredClone(result.replayBundle);
    const commit = [...forged.chain, ...forged.all_commits].find((c) => c.id === winnerId)!;
    // An editor with no signing key changes the disclosed pool size without touching the receipt payload
    // (which still holds the originally-signed value) — in EITHER direction: inflating it (making an
    // unselected single comparison look more exposed than it was) or deflating it (hiding real exposure,
    // exactly what a bad-faith producer of a biased win would want to do).
    commit.selectionPoolSize = mutate(commit.selectionPoolSize ?? null);
    const verdict = verifyReplayBundle(forged, { pinnedGateFingerprint: PIN });
    expect(verdict.pass).toBe(false);
    expect(verdict.checks.sealedFieldsAuthentic).toBe(false);
  });

  it('forging selectionPoolSize onto a REJECTED commit (from sealed null to a nonzero value) is also caught', async () => {
    const a = makeAdapter('forge-rejected', [1, 2, 3, 4, 5, 6], [1, 2, 3]);
    const result = await runFlywheelGenerations({
      rootPolicy: a.rootPolicy, proposer: a.proposer, evaluator: a.evaluator, promotionRule: meetsPromotionRule,
      holdout: a.holdout, anchor: a.anchor, maxGenerations: 3, signer: makeSigner(), dataSource: 'SYNTHETIC',
    });
    const forged = structuredClone(result.replayBundle);
    const rejected = forged.all_commits.find((c) => c.verdict === 'REJECTED')!;
    expect(rejected.selectionPoolSize).toBeNull(); // sealed null, not absent (this generation's adapter is symmetric)
    rejected.selectionPoolSize = 5; // an editor without the signing key tries to forge exposure onto it
    const verdict = verifyReplayBundle(forged, { pinnedGateFingerprint: PIN });
    expect(verdict.pass).toBe(false);
    expect(verdict.checks.sealedFieldsAuthentic).toBe(false);
  });

  it('a receipt signed before ADR-326 (selectionPoolSize never in the payload) is unchecked — additive, not a breaking change', () => {
    // Faithful reconstruction of a pre-ADR-326 receipt (same technique `units.test.ts` uses for every
    // other BOUND_KEYS entry's own backward-compat test): sign a payload that never carried the key in
    // the first place, rather than stripping it from an already-signed one (which would just break the
    // signature and fail for the WRONG reason — see `units.test.ts`'s own "OLD-format receipt" test).
    const signer = makeSigner();
    const S = (over: Partial<Score> = {}): Score => ({ primary: 1, noopRate: 0, costPerWin: 1, regressed: false, ...over });
    const root: LineageCommit = {
      id: 'root', generation: 0, parents: [], mutation: null, primaryDelta: 0, anchorScore: null,
      verdict: 'ROOT', failureReasons: [], receipt: signer.sign({ kind: 'root', root: 'root' }), createdAt: 'g0',
    };
    const baselineScore = S({ primary: 5 });
    const candidateScore = S({ primary: 6, noopRate: 0.2 });
    const c1: LineageCommit = {
      id: 'c1', generation: 1, parents: ['root'], mutation: { target: 't', summary: 'adapt t' }, primaryDelta: 1,
      anchorScore: null, verdict: 'PROMOTED', failureReasons: [],
      // Pre-ADR-326 payload shape: every OTHER sealed field present, `selectionPoolSize` simply never
      // existed as a concept yet, so it was never part of what got signed.
      receipt: signer.sign({ kind: 'candidate', id: 'c1', target: 't', verdict: 'PROMOTED', primaryDelta: 1, baselineScore, candidateScore, anchorScore: null, failureReasons: [] }),
      createdAt: 'g1', baselineScore, candidateScore,
      // The live commit itself may carry `undefined`/absent too — a bundle from that era never had a
      // `selectionPoolSize` field on its `LineageCommit` objects at all.
    };
    const bundle: ReplayBundle = {
      data_source: 'SYNTHETIC', root_id: 'root', chain: [c1, root], all_commits: [c1],
      lift_curve: [], gate_fingerprint: gateFingerprint(meetsPromotionRule),
      verified_improvements: 1, anchor_surviving_improvements: 1, milestone_reached: false, created_at: 'g1',
    };
    const v = verifyReplayBundle(bundle);
    expect(v.checks.sealedFieldsAuthentic).toBe(true);
    expect(v.pass).toBe(true);
  });
});
