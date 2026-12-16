# ADR-326: Effort-aware escalation ladder: route to a (model, effort) rung, not a model

**Status**: Proposed (reference implementation in `@metaharness/router`, `src/escalation.ts`)
**Date**: 2026-12-15
**Project**: `ruvnet/metaharness`
**Related**: ADR-040 (adaptive cost-optimal routing), ADR-145 (router integration), ADR-148 (Barbarian & Scholar), ADR-160 (escalation scheduler, typed termination), ADR-182 (cost cascade), ADR-327 (role-staged development), ADR-328 (escalation memory in SIM)

## Context

`@metaharness/router` routes a query to the cheapest **model** predicted to clear a quality bar. Frontier coding agents now expose a second dial that moves both cost and quality: **reasoning effort** (Claude Code `--effort low|medium|high|xhigh|max`, Codex `model_reasoning_effort`). Some candidates have no effort dial at all, for example a local Hermes/llama.cpp model.

External measurements of whole coding stacks (retort, `adrianco/retort`) show that effort is a first-class routing variable, not a detail:

- On the same task, the same model at a different effort can move pass-rate as much as a model change, at a fraction of the cost step. Going up in effort is often cheaper than going up in model.
- A cold-start cheap→frontier ladder over real agents (retort exp-107/108, `plausibility-from-docs`, one Rust cell, low effort only) produced Haiku 5.5 at 34/35 requirements for $0.76 and Opus 5.5 at 34/35 for $9.31. The ladder had no rung that tried more effort on the cheap model before jumping to a 12× dearer one.

Today a caller that wants "low then medium for each model before trying a stronger model" must hand-write the cross product. The Barbarian & Scholar pattern (ADR-148) must also be re-implemented by every consumer. `Router` has no escalation API: it answers "which one", never "what next after this one failed". The in-loop cascade in `bench/swebench` switches OpenRouter models inside one agent run, so it cannot climb across separate agent CLIs either.

## Decision

Add an escalation ladder to `@metaharness/router` as a dependency-free module (`src/escalation.ts`, exported from the package root).

1. **A rung is (agent, model, effort).** `Rung = { id, model, effort?, agent?, cost }`. `effort` is omitted for a candidate with no effort dial. `cost` is the caller's relative cost estimate for one attempt, so the router stays unit-agnostic, as `costPerMTok` already is.
2. **`effortLadder(models, opts)` expands the cross product in a deliberate order.** For each model, in the order given, it emits one rung per effort in that model's `efforts`, defaulting to `opts.efforts`, which defaults to `['low', 'medium']`. All efforts of one model come before the next model. A model declared with `efforts: []` emits a single rung with no effort. `opts.order: 'cost'` instead sorts every rung by `cost` (stable on ties). The default `'given'` honours the caller's ladder, which is what a measured ramp encodes.
3. **`escalate()` climbs the ladder** for one problem. It calls a caller-supplied `attempt(rung, ctx)` until one succeeds or a bound is hit. Every exit carries a typed `TerminationReason`, using ADR-160's vocabulary: `success`, `ladder_exhausted`, `budget_exhausted` (cost), `max_escalations` (attempt count) or `attempt_error`. The receipt lists every attempt with its rung, success, score, diagnosis and cost. Success is the caller's verdict from its own gate or oracle. The router never grades (ADR-072 frozen-scorer principle).
4. **`Router` is unchanged.** The ladder is the cold-start and fallback path. When enough labelled examples exist, a caller can still use `Router.route()` to pick a first rung, then `escalate()` from it.

## Consequences

- "Low and medium for each model before a stronger model" is one call: `effortLadder([{model:'haiku'}, {model:'opus'}])`.
- Effort is visible in every receipt, so a consumer can measure where effort steps beat model steps.
- No new dependency; the existing `Router` API and behaviour are untouched.
- Cost: more rungs means more attempts on a hard problem. The bounds in (3) and the memory in ADR-328 limit that.

## Alternatives considered

- **Treat each (model, effort) as a separate `RouterCandidate`.** Works for `route()` but gives no ordering or escalation semantics, and a cold-start task has no examples to k-NN over.
- **Put the ladder in `@metaharness/darwin`.** Darwin evolves harness policy; picking the next rung is routing. Darwin keeps the memory (ADR-328), and the router stays dependency-free.
- **A learned difficulty score to decide escalation.** PR #493 measured an escalation predictor as weak. Darwin LEARNINGS §25 recommends gating escalation on binary ground truth, which is what `attempt()`'s verdict is.

## Test Contract

`packages/router/__tests__/escalation.test.ts`:

- `effortLadder` emits efforts within a model before the next model, with no effort rung for `efforts: []`, and with `order: 'cost'` sorting stably.
- `escalate` stops at the first success, and the receipt contains exactly the attempts made.
- Each `TerminationReason` is reachable and returned (no silent exit): `ladder_exhausted`, `budget_exhausted`, `max_escalations` and `attempt_error` (an `attempt()` that throws).

## References

- retort exp-107/108 ramps: `adrianco/retort`, `docs/past-experiments.md`, `metaharness-blog.md`.
- ADR-148 (Barbarian & Scholar), ADR-160 (bounded loops, typed termination), Darwin `LEARNINGS.md` §5 and §25.
