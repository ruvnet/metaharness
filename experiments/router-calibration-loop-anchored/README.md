# router-calibration-loop-anchored

The rung-2 follow-up ADR-250 named but deliberately did not build:
> "The router-calibration-loop refutation feeds a design consequence forward:
> closing the credit→router loop needs outcome-anchored labels with credit as
> per-turn modulation, not raw `toQualityLabels` output. That follow-up is a
> new rung-2 experiment before any rung-3 attempt on routing economics."

**This is that experiment.** `experiments/router-calibration-loop` (merged
2026-11-10, PR #490) found raw `toQualityLabels` output is a *relative*,
within-trajectory-standardized signal (fixed bound centered on
multiplier=1 → quality=0.5, **regardless of whether the trajectory
succeeded**), so feeding it straight into `RouterExample.quality` (an
*absolute* scale) washes the outcome level out: mean credit label on success
trajectories measured 0.478 vs 0.480 on failures — statistically
indistinguishable. Claim 2 (credit routes cheaper at equal-or-better quality
than naive 0/1 labels) was refuted on all 3 seeds as a direct consequence.

## The fix under test

```
anchor_k        = 0.5 + anchorStrength · (2·outcome − 1)        (0.5 ± anchorStrength)
modulation_k    = (creditQuality_k − 0.5) · (1 − anchorStrength)
anchored_k      = clip(anchor_k + modulation_k, 0, 1)
```

`creditQuality_k` is v1's unmodified `toQualityLabels` output (same
mechanism, same bound — nothing in `@metaharness/turn-credit` is touched).
`anchorStrength` is the one new, bounded hyperparameter. `outcome` is the
trajectory's own realized 0/1 result — already computed by the simulator for
both v1 and this experiment, just never carried into the exported label
before. v1's own files are **not modified**; this experiment imports
`CONFIG`/`drawTask`/`genEpisode`/`mulberry32` from it so all three arms
(naive, raw credit, anchored) share identical task/episode draws (common
random numbers) and are therefore directly comparable.

Literature support (graded by tonight's research fan-out, see the Dream
Cycle gist): "advantage-scale calibration" (arXiv:2609.19164) names exactly
this failure mode — GRPO-family within-group normalization silently
discards absolute scale — as a known defect class, not a modeling mistake
specific to this codebase. PROGRS (arXiv:2604.02341) and OPRL/iStar
(arXiv:2509.19199) both independently converge on the same reconstruction
shape used here: an explicit, dominant outcome term plus a bounded,
group/trajectory-centered process term layered on top — i.e. `outcomeLevel +
modulation`, not `modulation` alone. Both sources are single-paper (grade C)
— this is motivating prior art, not independent confirmation.

## Measured results (SYNTHETIC, seeds 11/23/47, anchorStrength=0.3 default)

```
== calibration (held-out predictedQuality vs realized 0/1; lower is better) ==
arm       ECE        Brier
naive     0.275833   0.288433
credit    0.221299   0.271027
anchored  0.121693   0.224591

== economics (200 held-out tasks/seed, qualityBar=0.7, common random numbers) ==
arm       cost($)    quality
naive     1.499928   0.733333
credit    1.601367   0.698333
anchored  1.796310   0.768333

anchored label mean: successTraj≈0.748  failTraj≈0.222   (v1 raw credit: 0.478 / 0.480)
```

### Verdicts (at default anchorStrength=0.3)

- **Claim 1 — anchored ECE < naive ECE: SUPPORTED (3/3 seeds).** 0.1217 vs
  0.2758, and unlike v1's credit arm this is *not* a resolution artifact: the
  anchored label's success/fail trajectory means are now 0.748 vs 0.222 — a
  real, outcome-anchored separation — not v1's near-base-rate 0.478/0.480
  collapse. The mechanism that failed is fixed.
- **Claim 3 — anchored beats raw credit on both axes: SUPPORTED (3/3
  seeds).** Lower ECE (0.1217 vs 0.2213) **and** higher realized quality
  (0.7683 vs 0.6983) than v1's raw-credit arm, at every seed.
- **Claim 2 — anchored cost ≤ naive cost at equal-or-better quality:
  REFUTED (3/3 seeds), but not for the same reason v1's credit arm failed
  it.** Anchored *quality* beats naive (0.768 vs 0.733) — the labels are
  now informative enough to route more tasks to frontier when it matters.
  But that is exactly why cost rises (1.796 vs 1.500): sharper, correctly
  outcome-separated predictions clear the qualityBar on *more* tasks (higher
  `metBarShare`), and more of those routes go to the pricier model. This is
  a quality-for-cost trade, not a calibration failure — the opposite problem
  from v1 (v1 failed by routing cheap on hard tasks it shouldn't have;
  anchored routes frontier on tasks naive would have risked on cheap).

### Darwin-bounded search over anchorStrength (real `@metaharness/darwin`
numeric-genome engine, ADR-272; $0, no LLM calls — see `darwin.mjs`,
`darwin-lineage.json`)

3 generations × 4 children (17 records incl. baseline), seed 2026, bounds
anchorStrength ∈ [0.05, 0.45]. Frozen fitness (stated before running, see
`darwin.mjs` header): `primary = 0.5·calibrationGain + 0.5·economicsGain`,
`regressed` if anchored quality drops >1pt below naive or anchored ECE
exceeds naive ECE.

- **Winner: anchorStrength ≈ 0.362** (vs default 0.3), primary 0.2199 vs
  baseline's 0.1806 — found in generation 1, never displaced by generations
  2-3's further mutations. Improves the cost trade-off (economicsGain
  −0.0996 vs −0.1976 at default) while barely moving calibrationGain (0.539
  vs 0.559).
- **`economicsGain` is negative at every one of the 17 sampled points across
  the full [0.05, 0.45] range** — claim 2 is not a tuning failure at
  anchorStrength=0.3; it is a structural property of outcome-anchoring
  *within this simulator's cost/quality surface*. No point in the searched
  range makes anchored cheaper than naive while also beating it on quality.
  `regressed` was `false` for all 17 records — the hard quality/calibration
  floor was never breached, so nothing here is a safety failure, just an
  honest Pareto trade the bounded search could not escape.
- Replay-verified: re-running `darwin.mjs` reproduces `darwin-lineage.json`
  byte-for-byte (STEP 13.1).

## Honest bounds — read before quoting these numbers

- **SYNTHETIC mechanism testbed, identical construction to v1.** Embeddings
  are simulated feature vectors; the cheap/frontier success surfaces,
  evidence generator, and distractor structure are v1's, unmodified. This
  experiment is evidence about the LABEL-RECONSTRUCTION mechanism, not a
  benchmark claim about production routing, and **not** the ADR-248 §6 LIVE
  acceptance gate.
- **anchorStrength is a new, untuned-in-production hyperparameter.** The
  Darwin search bounds it to [0.05, 0.45] and found a local optimum at 0.362
  under a fitness function this experiment itself defines — it has not been
  validated against any other synthetic surface, let alone real trajectories.
- **Claim 2's refutation is evidence toward a design decision, not a
  verdict on one.** Whether "anchored routes correctly-but-more-expensively"
  is the right trade for production depends on how much a real deployment
  values the extra ~5pp of quality against the ~20% cost increase — a
  question this experiment surfaces but cannot answer; no ADR is opened
  for it (STEP 19: benchmark/experiment additions don't warrant one), and
  no production code (`@metaharness/turn-credit`, `@metaharness/router`) is
  touched.
- **Evidence mode is `verifier-delta-proxy`**, same as v1 — ordinal proxy
  scalars, not AgentOPSD log-prob gaps.
- Determinism: mulberry32-seeded only; `node run.mjs --check` and
  `node assert.mjs` prove byte-identical repeated runs; `darwin.mjs`
  independently re-verified byte-identical on a second run.

## Run it

```bash
node experiments/router-calibration-loop-anchored/run.mjs              # default anchorStrength=0.3
node experiments/router-calibration-loop-anchored/run.mjs --anchor=0.362 --check
node experiments/router-calibration-loop-anchored/assert.mjs           # determinism + invariant gate
node experiments/router-calibration-loop-anchored/darwin.mjs           # bounded search, reproduces darwin-lineage.json
```
