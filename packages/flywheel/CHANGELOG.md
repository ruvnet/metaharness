# 0.1.16 — 2026-12-21

Wire ADR-317's `IndependentReviewPacket` into `runProductionFlywheel` as the first runner that actually
consumes it: an optional `reviewGate` hook, consulted only after a generation's winning candidate already
passes every other promotion clause, whose returned packet is verified against that generation's own
bound digests (tenant/candidate/task/policy/evaluator/role). A missing or invalid packet blocks the
promotion; a valid one never authorizes one the base gate declined. Unset `reviewGate` is byte-identical
to every run before this field existed. Adds `LineageCommit.reviewVerdict` (optional) and the
`ReviewGateContext` type. Research-mode `runFlywheelGenerations` and every other runner remain unwired.

# 0.1.15 — 2026-11-10

Add an explicit production promotion mode: fresh independent paired suites, a fixed comparison-family alpha, and INCONCLUSIVE on missing or malformed evidence. Add durable pre-call hard budgets (`FileBudgetLimiter`, `InMemoryBudgetLimiter`) that charge failed and uncertain calls. Bind gate configuration, evaluator, corpora and budget history into signed receipts and replay. Fix sequential e-value overflow and underflow by working in log space, and give `withSequentialEvidence` a configuration-bearing fingerprint, so different alpha/lambda no longer share one gate identity.

Behaviour change: `metaharness flywheel run` now defaults to production mode. Existing CLI configs must set `promotionMode: 'research'` to keep the old behaviour. Library calls keep the research default.

# 0.1.13 — 2026-10-21

Bound canonicalization, reject non-finite signed numbers, clear failed proof claims, and reduce canonicalization allocations.

# Changelog
