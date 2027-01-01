# signal-flywheel — compounding, replay-verified lift THROUGH the ADR-249 scorer seams

**Data source: `SYNTHETIC` — a mechanism proof of the signal plumbing and gate
discipline, NOT a benchmark claim and NOT model capability.** See
[Honest bounds](#honest-bounds).

## What this demonstrates

The ADR-234/235 flywheel (`runFlywheelGenerations`, the **default frozen
`meetsPromotionRule` gate** — no custom rule supplied — a holdout suite, a
never-optimized-against anchor suite, Ed25519-signed lineage,
`verifyReplayBundle`) can run its Evaluator **entirely through the new ADR-249
signal seams** of darwin-mode's frozen scorer:

1. **Trace-quality seam** — every simulated run's per-turn verifier-delta
   evidence is processed with ADR-248 `@metaharness/turn-credit`
   (`evidenceFromScorePairs` → `processTrajectory`, verifier-delta-proxy mode),
   and a `[0,1]` quality figure is derived from `creditByLabel` + the bounded
   multipliers (0.6 × outcome-aligned credit concentration + 0.4 × mean
   multiplier position in `[1−λb, 1+λb]`). That figure is injected as
   `signals.traceQuality` into `scoreVariant`.
2. **Cost seam** — deterministic abstract cost-units (tool-turns executed ×
   attempts, batching-discounted; **never wall-clock**) are injected as
   `signals.cost = { units, budgetUnits }`.

The seam-fed `ScoreCard` is projected onto the flywheel `Score` axes:
`primary = finalScore`, `noopRate` = fraction of runs that committed nothing,
`costPerWin` = units per successful run, `regressed` = safety zeroing.

The domain is a **seeded synthetic harness policy** — flywheel levers
`{retryLimit, toolOrder, contextDepth, batchMode}` driving a deterministic
simulator that emits darwin-mode `RunTrace`-shaped runs (fnv1a/mulberry32
seeded; no `Date.now()`/`Math.random()` anywhere in a measured path).

## Result (committed `bundle.json`)

- **Generations run:** 8 (32 candidates: 4 levers × 8 generations)
- **Promotions:** 4, **all anchor-surviving** → `milestone_reached: true`
- **Replay verification:** **PASS** (all six checks, including ADR-235 gate
  re-execution on the sealed scores through the library-default rule, and a
  gate-fingerprint match proving the DEFAULT gate decided every promotion)

Lift curve (holdout `primary` = seam-fed darwin `finalScore`; anchor = frozen
suite the wheel never optimizes against):

| gen | mutation                 | primary  | Δ         | anchor   | noopRate | costPerWin | poolSize |
|-----|--------------------------|----------|-----------|----------|----------|------------|----------|
| 0   | (root: 0/scatter/shallow/off) | 0.330911 | —    | 0.330580 | 1.000000 | — (0 wins) | —        |
| 1   | `toolOrder → grounded`   | 0.330967 | +0.000056 | 0.332837 | 0.416667 | — (0 wins) | 1        |
| 2   | `contextDepth → deep`    | 0.897456 | +0.566489 | 0.627526 | 0.000000 | 7.636364   | **2**    |
| 3   | `retryLimit → 1`         | 0.944356 | +0.046900 | 0.931884 | 0.000000 | 7.583333   | 1        |
| 4   | `batchMode → on`         | 0.972386 | +0.028030 | 0.944352 | 0.000000 | 5.460000   | **2**    |

`poolSize` (new field, ADR-326) is `selectionPoolSize` off the committed lineage commit: of the 4
levers tried that generation, how many individually cleared the frozen gate before the highest-`primary`
one among them was picked as the winner. gen-2 and gen-4 — including the single largest lift in this
whole run, +0.566489 — were picked from a tied field of **2** gate-passers on the SAME holdout used to
score them, not a lone comparison; gen-1 and gen-3 had exactly one gate-passer, so no selection happened
there. See [Winner's-curse exposure](#winners-curse-exposure-adr-319) below.

Root → final primary: **0.330911 → 0.972386 (×2.938512)**; final policy
`{retryLimit: 1, toolOrder: grounded, contextDepth: deep, batchMode: on}`.
The gen-2 win **compounds on** gen-1 (deep context only pays off because the
grounded tool order is already in place).

The gate's rejections are the other half of the demonstration:

- **The cost seam produced a real rejection:** gen-1 `retryLimit → 1` doubled
  units (36 → 72, over the 66-unit budget) without buying a win, so the seam
  dropped `costEfficiency` and `primary` **fell** below baseline →
  `primary_regressed`.
- **The no-op clause is load-bearing, both ways:** gen-1's promotion was earned
  almost entirely on `noopRate` (1.0 → 0.416667; the primary delta was
  +0.000056). Once `noopRate` hit its floor of 0 at gen-2, a candidate that
  ties it at 0 may still be promoted, but only on a strict gain elsewhere
  (higher `primary` or lower `costPerWin`) — gens 3 and 4 were promoted that
  way, and 12 zero-lift ties at the floor were rejected
  (`no_improvement_at_noop_floor`).
- 28 of 32 candidates were rejected (rejection-reason counts:
  `primary_regressed` 23, `cost_per_win_worsened` 19,
  `no_improvement_at_noop_floor` 12, `noop_rate_not_improved` 11;
  conjunctive, so one candidate can carry several; two rejected candidates
  passed every gate clause but lost winner selection to a higher-primary
  sibling).

**History:** the first committed run (before #306/#307) showed only 2
promotions: once `noopRate` reached 0, the old strict `candidate.noopRate <
baseline.noopRate` clause could never be satisfied again, so every later
candidate — including `retryLimit → 1` at a higher primary and lower cost —
was rejected with `noop_rate_not_improved`. That lockout was the bug #306
fixed; this bundle was regenerated under the fixed default gate (new
`gate_fingerprint`).

## Winner's-curse exposure (ADR-326)

`runFlywheelGenerations` picks each generation's winner as the highest-`primary`
candidate among every candidate that individually cleared the frozen gate on
the SAME holdout — an argmax over a same-suite comparison. Wang & Qi
(arXiv:2610.27465 §D, NeurIPS 2026 AgenticOS workshop) measure exactly this
shape on a real agent platform and find, at their scale, a winner's-curse
component of **+0.11** (95% task-resampling-bootstrap CI `[−0.08, 0.33]`,
**not significant at p=0.13** — their own result is suggestive, not proven) on top of a
common-to-every-candidate training/test gap of +0.09: "the extra gain of the
candidate that was picked because it scored best on training."

This run makes the analogous quantity visible rather than claiming to correct
it: every promoted commit now carries `selectionPoolSize` — the count in the
new `poolSize` column above — sealed into its signed receipt and checked by
`verify.mjs`/`verifyReplayBundle`'s existing `sealedFieldsAuthentic` check, so
it cannot be edited post-hoc without the signing key. gen-2's +0.566489 (this
run's single largest, curve-defining lift) and gen-4's +0.028030 were both
argmax picks over 2 gate-passing levers on the selection suite; gen-1's and
gen-3's were not (pool size 1, nothing to select among). **This does not mean
gen-2's real lift is smaller** — the synthetic domain has no noise, so there
is no sampling variance here for a winner's curse to act on, and a rerun is
byte-identical (`run.mjs --check`). It means: in a domain WITH noise (any real
evaluator), a reader should not treat a `poolSize ≥ 2` generation's `Δ` as an
unbiased single comparison, the same way `noopRate`/`costPerWin` are frozen by
the gate but `primary` itself only gets a survival check (the anchor), never a
confirmatory re-measurement. The paper's own recommended corrections —
promoting on the lower end of a confidence interval instead of the best
training score (Thomas et al., 2015) and/or an Efron-style selection-bias
correction — are NOT implemented here; they are **next steps**, not claimed.

## Reproduce

```
node run.mjs        # runs the flywheel, rewrites bundle.json, prints measurements
node verify.mjs     # independent replay of the COMMITTED bundle; exit 0 ⇔ PASS
node run.mjs --check  # re-runs fresh and asserts byte-identity with bundle.json
```

**Determinism / byte-identity:** re-running `run.mjs` reproduces `bundle.json`
byte-for-byte **except two fields per receipt**: `receipt.signature` and
`receipt.publicKey` (the library's `makeSigner` mints a fresh per-process
Ed25519 keypair; receipts still verify against the embedded key). Nothing else
differs — `created_at`/`createdAt` are caller-supplied `SYNTHETIC#genN` labels,
not clock timestamps. `node run.mjs --check` proves this by re-running and
comparing against the committed bundle with only those two fields masked.
(`primaryDelta` values inside the bundle are raw library-computed differences;
all numbers *reported* by the runner are rounded to 6 decimals.)

## Honest bounds

- **Synthetic domain, favorable by construction.** The simulator was designed
  so that better levers genuinely produce better turn-level evidence, fewer
  no-ops, and cheaper wins. A rising lift curve here proves the **signal
  plumbing** (turn-credit → `scoreVariant` seams → flywheel `Score` axes →
  frozen default gate → signed, replayable lineage) and the **gate's
  discipline** — it is *not* evidence that any model, harness, or policy is
  better at any real task, and it reproduces no benchmark number.
- The bundle is stamped `data_source: 'SYNTHETIC'`, and `verify.mjs` fails if
  that stamp is missing. **The ADR-248 §6 LIVE acceptance gate is NOT
  satisfied by this experiment and nothing here should be read as claiming it
  is** — a live run is separate future work with its own measured evidence.
- Turn-credit ran in `verifier-delta-proxy` mode (ordinal proxy, `proxy: true`
  end to end), not AgentOPSD-proper log-prob gaps.
- The trace-quality mapping (0.6·concentration + 0.4·multiplier position) and
  the cost model (tool-turns, 5.5 units/task budget) are one defensible choice
  each, not measured optima. Per ADR-249, the injected signals are **trusted,
  not verified** by the scorer; here the producer is a seeded simulator, so
  they are reproducible by construction.
- The gen-1 primary delta (+0.000056) is within what landscape noise could
  plausibly move on a different seed set; the promotion's load-bearing clause
  was the no-op improvement, and the frozen gate — not the author — made the
  call. The first committed run's post-gen-2 all-reject plateau was the
  no-op-floor lockout fixed in #306/#307, not a property of the domain (see
  History above).
- **The selection-pool disclosure (ADR-326) is deterministic here, so it
  proves nothing about the magnitude of winner's-curse bias on THIS run** —
  the simulator has no sampling noise, so `poolSize ≥ 2` at gen-2/gen-4 cannot
  by itself be cashed out as "the real lift is smaller than reported" in a
  noiseless domain. It demonstrates the plumbing (the field is computed,
  sealed, replay-checked, and non-zero on real multi-candidate generations in
  this repo's own flagship evidence artifact), not a live measurement of the
  bias itself. See [Winner's-curse exposure](#winners-curse-exposure-adr-319).
