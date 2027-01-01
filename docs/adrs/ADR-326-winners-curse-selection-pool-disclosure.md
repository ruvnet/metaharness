# ADR-326: Winner's-curse selection-pool disclosure in the flywheel lineage

- **Status**: Accepted — implemented in `packages/flywheel/src/{types,run,production-run,replay,lineage,cli,validate-bundle}.ts`, regression-tested in `packages/flywheel/__tests__/{selection-pool-size,validate-bundle}.test.ts`, demonstrated on the real committed `experiments/signal-flywheel/bundle.json`. An independent critic's review (same session) found a real gap in `validate-bundle.ts`'s coverage of the new field and an asymmetric-sealing inconsistency versus `anchorScore`; both fixed before filing — see the linked PR for the critic's full report.
- **Date**: 2027-01-01
- **Deciders**: ruv (Dream Cycle — flywheel-promotion night)
- **Tags**: flywheel, promotion, evidence-integrity, statistics, metaharness
- **Related**: ADR-234/235 (the flywheel macro-loop + re-executing verifiers), ADR-249 (additive scorer seams — the precedent this ADR's field follows), ADR-250 (the SOTA-proof ladder — this is a rung-2 disclosure, not a rung-3+ claim), ADR-317 (independent review context isolation — a sibling evidence-integrity gap in the same package), ADR-318 (multi-generation improvement proof protocol)
- **Artifacts**: `packages/flywheel/src/types.ts` (`LineageCommit.selectionPoolSize`, `LiftPoint.selectionPoolSize`), `packages/flywheel/src/run.ts`, `packages/flywheel/src/production-run.ts`, `packages/flywheel/src/replay.ts` (`BOUND_KEYS`), `packages/flywheel/src/lineage.ts` (`computeLiftCurve`), `packages/flywheel/src/cli.ts` (`graph`)

---

## Context

`runFlywheelGenerations` (research mode, `run.ts`) and `runProductionFlywheel` (production mode,
`production-run.ts`) both select a generation's winner identically: propose one candidate per
mutation target, evaluate every candidate on the SAME holdout suite, gate each candidate
individually through `meetsPromotionRule` (or an injected stricter rule), then pick the
highest-`primary` candidate among those that individually cleared the gate —
`candidates.filter(c => c.promote).sort((a, b) => b.score.primary - a.score.primary)[0]`.

This is an argmax over a same-suite, same-metric comparison. When more than one candidate clears
the gate in a generation, the winner's own `primaryDelta` — the number that becomes "the lift" in
the lineage, the lift curve, and every human-facing report (`flywheel graph`, this repo's gists and
issues) — is a max-of-N order statistic on the data that was used to pick it, not a single
unbiased comparison. Wang & Qi ("Recoverability and Verifier Strength: Two Measured Preconditions
for Unattended Agent Self-Improvement", arXiv:2610.27465 §D, NeurIPS 2026 AgenticOS workshop)
measure this exact shape — "the extra gain of the candidate that was picked because it scored best
on training, known as the winner's curse" — on a real agent platform: **+0.11** (95%
task-resampling-bootstrap CI `[-0.08, 0.33]`, **not significant at their scale**, p=0.13), on top
of a separate, also-not-significant **+0.09** common-to-every-candidate training/test gap. Neither
component is proven at the paper's scale; the effect is real in statistical theory (selection bias
/ the "optimizer's curse") but this specific paper's own measurement of its magnitude is
inconclusive, and this ADR does not claim otherwise.

Nothing in `@metaharness/flywheel` today records, seals, or discloses how many candidates were
compared to produce a winner. The frozen anchor suite (ADR-234's anti-Goodhart guard) only checks
that the winner does not REGRESS the anchor — it is a survival gate, not a confirmatory
re-measurement of the primary metric, and it says nothing about how many siblings the winner beat.
Production mode's independent-suite re-evaluation (`production-run.ts`'s `independent` evidence,
gated via `production-gate.ts`'s `meetsPromotionRule({baseline: p.baseline, candidate: p.candidate})`)
is a real, existing mitigation for the "every candidate shares a gap between training and test"
component — but it re-evaluates only the ALREADY-SELECTED winner, never the full pool, so it
cannot reveal how large that pool was, and the value still recorded as `primaryDelta` in the
lineage is the selection-suite score, not the independent-suite score.

A reviewer reading a promoted commit, a lift-curve point, or `flywheel graph`'s output today has no
way to tell a single-candidate win (no selection, no bias) from a multi-candidate argmax pick
(potential upward bias, growing with pool size) — both render identically.

## Decision

Add one optional field, `selectionPoolSize?: number`, to `LineageCommit` (and its mirror,
`selectionPoolSize: number | null`, on `LiftPoint`): the count of candidates that individually
cleared the frozen gate in the winner's generation, among which the highest-`primary` one was
picked. Populated in both `run.ts` (`promotable.length`) and `production-run.ts`
(`selectionPool.length`), on the winning commit only — a `REJECTED` commit was not selected from
anything, and the gen-0 `ROOT` commit has no selection either.

Following the ADR-249/ADR-235 precedent for evolving frozen decision code — **additive optional
fields, byte-identical when absent** — this field:

- **Never participates in any promotion decision.** It is computed strictly after
  `meetsPromotionRule` (or the injected rule) has already decided every candidate's `promote`
  verdict and the winner has already been picked; nothing reads it back into a comparison.
- **Is sealed into the signed receipt payload** in both run loops, so an editor without the
  signing key cannot inflate OR deflate a promoted commit's disclosed pool size. `replay.ts`'s
  pre-existing `BOUND_KEYS` mechanism (ADR-254 addendum's sealed-field-binding pattern) gets one
  new entry, checked only when a payload opts in (`if (!(k in payload)) continue`) — a bundle
  signed before this ADR existed is unaffected and still replays PASS.
- **Is surfaced**, not buried: `flywheel graph`'s CLI output now annotates a lift-curve line with
  "(selected from N gate-passing candidates — delta may overstate; see ADR-326)" whenever
  `selectionPoolSize > 1`.

This ADR deliberately does **not** implement either correction the cited paper itself recommends
("promoting a candidate on the lower end of its confidence interval rather than on its best
training score," or an Efron/Tweedie-style selection-bias correction for the best of several). Both
require either per-candidate confidence intervals (this package's `sequentialEvidence`/e-value
machinery already computes something close, but only when an Evaluator opts into
`Score.itemWins`, and only across GENERATIONS, not within one generation's candidate pool) or a
held-out confirmation sample the selection step never touches for EVERY candidate, not just the
winner. Both are real future work, not implemented here, and not claimed to be.

## Consequences

- **Positive**: every future promoted commit discloses the size of the pool its `primaryDelta` was
  selected from. A human (or a future automated check) reading a lineage can now distinguish "one
  candidate, no selection" from "argmax over N" and weight the reported lift accordingly — exactly
  the disclosure ADR-250's honesty discipline calls for ("an honest null is shippable; an
  overstated claim is a defect" extends naturally to "an undisclosed selection effect is a defect
  of omission").
- **Positive**: demonstrated on this repo's own flagship evidence artifact — `experiments/signal-flywheel`'s
  regenerated (byte-identical) `bundle.json` shows 2 of its 4 real promotions, including the single
  largest lift in that run (+0.566489), were picked from a tied pool of 2 gate-passers, not a lone
  comparison.
- **Negative / honest limitation**: this ADR discloses exposure, it does not correct it. A
  `selectionPoolSize > 1` commit's `primaryDelta` remains exactly as potentially-biased as before
  this change — nothing about its promotion, its lineage position, or its numeric value changed.
  The synthetic `signal-flywheel` domain is noiseless and deterministic, so `poolSize ≥ 2` there
  cannot be read as evidence the bias is large, or present at all, on that specific run — only that
  the plumbing correctly detects and seals a real multi-candidate pool when one occurs.
- **Negative / honest limitation**: `selectionPoolSize` is computed pre-anchor-survival-check in
  both loops (the pool of base-gate-passers, before the anchor is consulted). This is the
  semantically correct quantity for "how many candidates the argmax was over" (the anchor check
  only ever removes the ALREADY-CHOSEN winner, never re-ranks the pool), but a future reader should
  not assume it also means "how many would have survived the anchor too" — it doesn't claim that.
- **No regression**: the existing 312-test `@metaharness/flywheel` suite, the 9-package downstream
  sweep (`autogenous`, `create-agent-harness`, `darwin-mode`, 5×`evals-*`), and
  `experiments/signal-flywheel`'s replay/byte-identity checks are all unchanged and green.

## Alternatives considered

1. **Correct the bias now** (confidence-interval-based promotion or an Efron/Tweedie shrinkage
   estimator). Rejected for tonight: both require either wiring per-candidate statistical evidence
   through every call site (a materially bigger, riskier change) or a second held-out suite
   evaluated for every candidate, not just the winner (a cost and interface change beyond one
   night's evaluation budget). Banked as the explicit next step, matching the cited paper's own two
   named corrections.
2. **Only disclose it in the CLI/docs, don't seal it into the receipt.** Rejected: an unsealed
   disclosure field is strictly worse than no field — a bundle editor without the signing key could
   silently shrink a winner's disclosed pool size to make a biased promotion look unselected,
   defeating the point.
3. **Extend `analyzeBundle`'s per-lever `TargetStat` (F-P2 mutation-effectiveness) with mean pool
   size too.** Deferred, not rejected: a natural follow-up once the raw field has shipped and been
   observed on a few more real runs; left out to keep this diff to one conceptual change.

## Test contract

- A generation with >1 gate-passing candidate records `selectionPoolSize` equal to that count on
  the winner; every rejected sibling in the same generation has no such field.
- A generation with exactly 1 gate-passing candidate records `selectionPoolSize === 1`.
- `LiftPoint.selectionPoolSize` mirrors the winning commit's value per promoted generation, and is
  `null` on the gen-0 root; `computeLiftCurve` is pure and reproduces it identically from the same
  chain.
- Forging `selectionPoolSize` on an already-signed commit (without the signing key) is caught by
  `verifyReplayBundle`'s `sealedFieldsAuthentic` check.
- A commit whose receipt payload never carried the key (pre-ADR-326 shape) still replays PASS — the
  check is additive, not a new requirement.
- The full pre-existing `@metaharness/flywheel` suite (312 tests before, 325 after — including fixes
  from an independent critic's review, see the linked PR) and the 9-package
  downstream sweep show 0 regressions; `experiments/signal-flywheel`'s `verify.mjs` and
  `run.mjs --check` both still PASS, byte-identical to the previously committed bundle.

## References

- Wang, De; Qi, Peng. "Recoverability and Verifier Strength: Two Measured Preconditions for
  Unattended Agent Self-Improvement." NeurIPS 2026 Workshop on AgenticOS. arXiv:2610.27465.
  (§D "The overstated gain", §E "Correcting the overstated gain" — cites Thomas et al. 2015, Thomas
  & Brunskill 2016, Sakhi et al. 2024 for CI-based promotion; Andrews et al. 2024, Efron 2011,
  Zöllner & Pritchard 2007 for selecting-the-best-of-several corrections.)
- `packages/flywheel/src/sequential.ts` — this repo's existing anytime-valid e-value machinery,
  which guards repeated-GENERATION testing but not within-generation candidate-pool selection; the
  natural home for a future CI-based correction.
