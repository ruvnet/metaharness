# ADR-328: Learn the ladder during the task: escalation outcomes in Darwin SIM

**Status**: Proposed (reference implementation: `ExperienceMemory`, `InMemoryExperience` and `simExperience()` in `@metaharness/router`, `src/escalation.ts`)
**Date**: 2026-12-15
**Project**: `ruvnet/metaharness`
**Related**: ADR-325 (Continual Self-Improvement Memory, `SimMemory`), ADR-326 (effort-aware ladder), ADR-327 (role-staged development), ADR-072 (frozen scorer), ADR-169 (patch memory and negative transfer)

## Context

An escalation ladder (ADR-326) without memory pays for the same failures every time. If Haiku at low effort failed `taskX/code/rust` yesterday, today's run should not start there. If Opus at medium effort was the cheapest rung that fixed `taskX/debug/integration`, the next run's debug stage should start at that rung.

ADR-325 already provides the store: `SimMemory` in `@metaharness/darwin`. It is append-only and hash-chained, keeps failures and regressions, scopes records by owner/repo/interface, and retrieves by exact problem key or lexically (optionally by vector). Its records already have the right shape: `problemKey`, `diagnosis`, `variantId`, `finalScore`, `promoted`, `evidenceIds`. The escalation scheduler is a harness-level optimizer choosing a structured policy (which rung next), so SIM's rule that "the memory belongs to the harness optimizer, not the task-solving agent" holds.

## Decision

1. **`ExperienceMemory` interface** in the router: `recall(problemKey, hint?)` returns `{ exact, similar }` outcomes, and `record(outcome)`. `InMemoryExperience` is a dependency-free implementation for tests and single runs.
2. **`simExperience(sim, scope)`** adapts a `SimMemory` without importing `@metaharness/darwin`. It uses a structural `SimMemoryLike` type (`append`, `select`), so the router stays dependency-free and Darwin stays the owner of persistence. Each attempt becomes one SIM record:
   - `problemKey` is the stage problem key.
   - `variantId` is the rung id.
   - `mutationSurface` is `escalation-rung`.
   - `diagnosis` is the caller's failure diagnosis (for example "missing R29: pinned ruvector commit").
   - `finalScore` is the score; `promoted` is whether the attempt succeeded.
   - `parentId` is the previous attempt in the same climb.
   - `scope.modelId` is the rung's model, and `interfaceId` is `metaharness.escalation.v1`.

   Failures are recorded: they are the point.
3. **`planLadder(ladder, recall, policy)`** turns memory into an order. It is deterministic and auditable, and every change it makes carries a stated reason.
   - **Exact evidence (same `problemKey`) may skip.** A rung with at least `skipAfterFailures` (default 1) recorded failures and no recorded success on this problem is skipped, with reason `known-failure`. If any rung has a recorded success, the climb **starts at the cheapest rung that succeeded**, and cheaper rungs are skipped with reason `below-known-success`, unless `exploreCheaper: true`.
   - **Similar evidence (other problem keys, lexical or vector match) never skips.** It is reported in the plan as `priors`. With `similarStart: true` (default off) it may choose the start rung when there is no exact evidence. This follows ADR-325: cross-problem and cross-model evidence is used "only as a prior, never as transfer evidence without independent reevaluation".
   - If skipping leaves nothing to run, the known-failed rungs are retried, cheapest first, rather than returning an empty climb. A recorded failure is one sample, not proof.
4. **The verdict stays independent.** Memory changes *which* rung is tried, never *whether* an attempt passed. `attempt()`'s gate is the only judge, consistent with ADR-072/ADR-325 ("the evaluator and scorer never read SIM").
5. **Diagnosis text is untrusted.** The router uses it only for lexical matching. A caller that shows it to an agent (for example in a repair prompt) must carry SIM's `UNTRUSTED PRIOR OPTIMIZER EVIDENCE` framing, as `SimMemory.context()` does.

## Consequences

- Within one task, a repeated stage (for example a debug stage re-entered after the next feature) starts where the last success was. Across tasks with the same problem key, the ladder converges on the cheapest rung that has worked.
- Hypothesis, not result: that memory-guided climbs reach the same pass rate as full climbs at lower cost. ADR-325's acceptance discipline applies before any default flips. That means a held-out trial with a full-ladder arm, an exact-memory arm and a similar-prior arm, with costs and negative transfer reported. Retort's ramp is a natural harness for that trial.
- Risk: a single failure from a non-deterministic agent can skip a rung that would usually pass. `skipAfterFailures` and the fallback in (3) bound this, and the plan's reasons make every skip visible.

## Alternatives considered

- **A new memory store in the router.** It would duplicate SIM's hash chain, scoping, journal and handoff work. ADR-325 exists so optimizers share one store.
- **Feed outcomes into `Router` examples (k-NN).** That needs an embedding per problem and has no notion of "known failure". It works later, once there are enough labelled rows, and `Router.fromExamples` can be trained from the same SIM records.

## Test Contract

In `packages/router/__tests__/escalation.test.ts`:

- `planLadder`:
  - skips known failures, with reasons;
  - starts at the cheapest known success;
  - lets `exploreCheaper` keep cheaper rungs;
  - never skips on similar-only evidence;
  - falls back to retrying known failures when everything would be skipped.
- `escalate` with `InMemoryExperience`: a second climb of the same problem starts at the first climb's winning rung.
- `simExperience` against a real `SimMemory` (darwin, dev dependency): records round-trip through `append`/`select`, pass `validateSimAttemptInput`, and exact versus similar recall is split by `problemKey`.

## References

- ADR-325 and `packages/darwin-mode/src/sim-memory.ts`.
- ADR-169 (negative transfer: inject nothing rather than a weak match).
- retort exp-107/108.
