# ADR-327: Role-staged development: a different ladder per role and component, with a repair stage seeded from the failed work

**Status**: Proposed (reference implementation `develop()` in `@metaharness/router`, `src/escalation.ts`)
**Date**: 2026-12-15 (amended 2026-12-16: in-climb feedback, decision 5)
**Project**: `ruvnet/metaharness`
**Related**: ADR-148 (Barbarian & Scholar), ADR-149 (closed-loop repair), ADR-160 (escalation scheduler), ADR-163 (typed handoffs), ADR-326 (effort-aware ladder), ADR-328 (escalation memory in SIM)

## Context

A real development task is not one routing decision. Different parts want different stacks:

- The Go service may be coded well enough by a local model at $0.
- The Rust core needs a cheap frontier model.
- Debugging an integration failure and running the test suite is where a frontier model earns its price.

ADR-148 measured the value of this division at the whole-task level: a cheap model banked the easy wins and a frontier model was escalated only on the residual. ADR-149 showed that repairing failed work beats starting over.

What is missing is a way to express this as a sequence of **stages**. Each stage has its own problem key and ladder, and a later stage can start from an earlier stage's best failed result instead of a fresh workspace.

## Decision

Add `develop(stages, opts)` to the escalation module.

1. **A `Stage`** is `{ name, problemKey, ladder, seed, dependsOn?, onlyIfDependencyFailed? }`.
   - `problemKey` names the recurring problem, for example `taskX/code/rust` or `taskX/debug/integration`. It is the key the memory learns under (ADR-328), so one task can learn "Hermes for Go code" and "Opus for debugging" separately.
   - `seed: 'fresh'` makes every attempt start clean. This measures the rung alone and is the right default for a coding stage.
   - `seed: 'best-failed'` hands the stage the best-scoring failed result of the stage it `dependsOn`. This is the repair/debug role.
2. **Stages run in order.** A stage whose dependency succeeded is skipped when it is marked `onlyIfDependencyFailed` (the usual debug stage). The typed handoff (ADR-163 pattern) is the `prior` field of the attempt context. It carries the dependency's best result object, which the router passes through without inspecting.
3. **Each stage is one bounded `escalate()`** (ADR-326) with its own budget. `develop()` also enforces a whole-run budget across stages. The run receipt is the list of stage receipts plus a typed overall termination.
4. **The router does not run agents.** `attempt(rung, ctx)` is the caller's executor (Claude Code, Codex, Hermes, a retort run). `ctx` carries `{ stage, problemKey, prior, attemptIndex, feedback, bestFailed }`.
5. **Every attempt is told why earlier attempts failed (amendment, 2026-12-16).** A repair *stage* runs only after a whole climb has failed. Inside a climb, each new rung used to start blind. Now `ctx.feedback` lists the distinct diagnoses of earlier failures at this problem key, newest first: first this climb's, then those remembered from earlier climbs (ADR-328 `recall().exact`). It is capped by `feedbackLimit` (default 5; 0 turns it off). `ctx.bestFailed` is this climb's highest-scoring failed attempt so far, with its diagnosis and work product. The router does not decide what to do with them. The executor can put the feedback in the agent's prompt, and it can build on `bestFailed.result` (repair) instead of `prior` (start the stage fresh). No extra attempts are made: the feedback rides on the attempt the ladder was going to make anyway.

## Consequences

- "Hermes codes Go, Haiku codes Rust, Opus debugs" is three stages with three ladders. With memory (ADR-328), the next task starts each stage at the rung that worked last time.
- A repair stage measures something different from a coding stage. Its success comes from repair on top of earlier work and is reported as such, so a consumer can keep "passed unattended" and "passed after repair" apart. Retort, for example, scores a self-repair pass at half credit.
- With decision 5, a rung that succeeds while building on `bestFailed` passed *as a repair*. The executor should say so in the diagnosis it records, so the memory's next plan does not read it as a cold pass at that rung.
- Out of scope: running stages in parallel (they are sequential here), and merging outputs from several components. Both belong to the caller's executor.

## Alternatives considered

- **One ladder per task.** Loses the per-component signal. In retort's data the cheapest passing stack differs by language for the same task.
- **Repair inside every rung (retry-with-feedback on each attempt).** Doubles the attempt count on the common path. A separate stage keeps repair explicit, budgeted and separately learned. Decision 5 takes the cheap half of this idea: the feedback goes to the *next* rung's attempt, not to an extra retry of the same rung.
- **No in-climb feedback (the original decision).** Rejected after the first real run. In retort's exp-109 the Go stage climbed seven rungs. Five in a row (Haiku `low`/`medium`, Sonnet `low`/`medium`, Opus `low`) failed the same clause of one requirement: a panic in the OpenTelemetry processor must be recovered by passing the data through as UNCHECKED. The judge's diagnosis named the file, the missing `recover()` and the fix after the first failure, and none of the later attempts saw it. That cost $5.83 before Opus `medium` met the stage for $4.52.

## Test Contract

In `packages/router/__tests__/escalation.test.ts`:

- Stages run in order.
- A `best-failed` stage receives the highest-scoring failed result of its dependency.
- An `onlyIfDependencyFailed` stage is skipped when the dependency succeeded.
- The whole-run budget stops later stages with `budget_exhausted`.
- Each attempt gets this climb's failures newest first, then remembered failures, one per distinct diagnosis, capped by `feedbackLimit`, plus this climb's best failed attempt and its result.
- A first attempt with no memory gets empty feedback and no `bestFailed`.
- A stage's `feedbackLimit` overrides `develop()`'s.

## References

- ADR-148, ADR-149; retort's self-repair second chance (`adrianco/retort`, `src/retort/run/workspace.py` `_seed_repair_workspace`).
