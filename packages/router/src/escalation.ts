// SPDX-License-Identifier: MIT
//
// Escalation ladder (ADR-326), role-staged development (ADR-327) and escalation memory
// in Darwin SIM (ADR-328).
//
// `Router` answers "which candidate?". This module answers "what next, after that one
// failed?". The ladder is ordered (agent, model, effort) rungs. `escalate()` climbs it for
// one problem until the CALLER's gate says an attempt succeeded, or a bound stops it with
// a typed reason. `develop()` runs several such climbs as stages: one per role/component,
// with a repair stage that starts from the best failed work. An `ExperienceMemory`
// (Darwin's `SimMemory` via `simExperience()`) records every attempt, failures included,
// so the next climb of the same problem skips what failed and starts at what worked.
//
// Dependency-free like the rest of the package: the router never runs an agent and never
// grades one. `attempt()` does both, and memory only changes the ORDER of rungs.

// ---------------------------------------------------------------------------------------
// Ladder (ADR-326)
// ---------------------------------------------------------------------------------------

/** One escalation step: an agent running a model at an effort level. */
export interface Rung {
  /** Stable id, recorded in receipts and memory, e.g. `claude-code:claude-haiku-5-5@low`. */
  id: string;
  model: string;
  /** Reasoning effort; omitted for a candidate with no effort dial (e.g. a local model). */
  effort?: string;
  /** Which agent/CLI runs the model (claude-code, codex, hermes, ...). */
  agent?: string;
  /** Caller's relative cost estimate for ONE attempt (any unit; budgets use the same unit). */
  cost: number;
}

export interface LadderModel {
  model: string;
  agent?: string;
  /** Efforts to try, in order. `[]` means "no effort dial": one rung. Default: opts.efforts. */
  efforts?: string[];
  /** Cost per attempt; a number for every effort, or a per-effort table. Default 0. */
  cost?: number | Record<string, number>;
}

export interface LadderOptions {
  /** Default efforts for models that do not list their own (default `['low', 'medium']`). */
  efforts?: string[];
  /** `given` (default): models in the order listed, efforts within each model.
   *  `cost`: every rung sorted by cost, stable on ties. */
  order?: 'given' | 'cost';
}

export function rungId(r: { agent?: string; model: string; effort?: string }): string {
  return `${r.agent ? r.agent + ':' : ''}${r.model}${r.effort ? '@' + r.effort : ''}`;
}

/** Expand models x efforts into a ladder: all efforts of a model before the next model. */
export function effortLadder(models: LadderModel[], opts: LadderOptions = {}): Rung[] {
  const defaults = opts.efforts ?? ['low', 'medium'];
  const rungs: Rung[] = [];
  for (const m of models) {
    const efforts = m.efforts ?? defaults;
    const costOf = (effort?: string): number =>
      typeof m.cost === 'number' ? m.cost : (effort && m.cost?.[effort]) || 0;
    if (efforts.length === 0) {
      rungs.push({ id: rungId(m), model: m.model, agent: m.agent, cost: costOf() });
      continue;
    }
    for (const effort of efforts) {
      rungs.push({ id: rungId({ ...m, effort }), model: m.model, agent: m.agent, effort, cost: costOf(effort) });
    }
  }
  const ids = new Set<string>();
  for (const r of rungs) {
    if (ids.has(r.id)) throw new Error(`effortLadder: duplicate rung ${r.id}`);
    ids.add(r.id);
  }
  if (opts.order === 'cost') {
    return rungs.map((r, i) => [r, i] as const).sort((a, b) => a[0].cost - b[0].cost || a[1] - b[1]).map(([r]) => r);
  }
  return rungs;
}

// ---------------------------------------------------------------------------------------
// Memory (ADR-328)
// ---------------------------------------------------------------------------------------

/** One scored attempt, as remembered. */
export interface Outcome {
  problemKey: string;
  rungId: string;
  success: boolean;
  /** Caller's score, 0..1 (default 1 on success, 0 on failure). */
  score: number;
  /** Why it failed (or what it did); untrusted text, used for lexical matching only. */
  diagnosis: string;
  /** ISO timestamp. */
  at: string;
  /** Score minus the best earlier score in the same climb (0 for the first attempt). */
  delta?: number;
  evidenceIds?: string[];
}

export interface Recall {
  /** Outcomes recorded under THIS problem key: may skip rungs. */
  exact: Outcome[];
  /** Outcomes from other, lexically/semantically similar problems: priors only. */
  similar: Outcome[];
}

export interface ExperienceMemory {
  recall(problemKey: string, hint?: string): Promise<Recall>;
  record(outcome: Outcome): Promise<void>;
}

function words(s: string): Set<string> {
  return new Set(s.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []);
}

/** Dependency-free memory for tests and single runs; same split as `simExperience`. */
export class InMemoryExperience implements ExperienceMemory {
  readonly outcomes: Outcome[] = [];
  async recall(problemKey: string, hint = ''): Promise<Recall> {
    const q = words(`${problemKey} ${hint}`);
    const exact = this.outcomes.filter((o) => o.problemKey === problemKey);
    const similar = this.outcomes
      .filter((o) => o.problemKey !== problemKey)
      .map((o) => {
        const body = words(`${o.problemKey} ${o.diagnosis}`);
        let hits = 0;
        for (const w of q) if (body.has(w)) hits++;
        return { o, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .map((x) => x.o);
    return { exact, similar };
  }
  async record(outcome: Outcome): Promise<void> {
    this.outcomes.push({ ...outcome });
  }
}

/** The parts of `@metaharness/darwin`'s SimMemory this adapter uses (structural, no import). */
export interface SimScopeLike {
  ownerId: string;
  repoId: string;
  interfaceId: string;
  modelId: string;
  benchmarkId: string;
  harnessVersion: string;
}
interface SimRecordLike {
  id: string;
  createdAt: string;
  scope: SimScopeLike;
  problemKey: string;
  diagnosis: string;
  variantId: string;
  mutationSurface: string;
  finalScore: number;
  observedDelta: number;
  promoted: boolean;
  evidenceIds: string[];
}
export interface SimMemoryLike {
  append(input: Record<string, unknown>): Promise<{ id: string }>;
  select(query: {
    scope: SimScopeLike;
    query: string;
    mode: 'full' | 'retrieval';
    allowCrossRepo?: boolean;
  }): Promise<{ records: SimRecordLike[] }>;
}

export const ESCALATION_SURFACE = 'escalation-rung';
export const ESCALATION_INTERFACE = 'metaharness.escalation.v1';

export interface SimExperienceOptions {
  /** Owner/repo/benchmark/version of the store; `interfaceId` defaults to ESCALATION_INTERFACE
   *  and `modelId` is set per record from the rung (so cross-model recall works). */
  scope: Omit<SimScopeLike, 'interfaceId' | 'modelId'> & { interfaceId?: string };
  /** Map a rung id back to its model for `scope.modelId` (default: the rung id itself). */
  modelOf?: (rungId: string) => string;
  allowCrossRepo?: boolean;
  /** Most similar-problem outcomes to return (default 20). */
  maxSimilar?: number;
}

const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s) || '-';
// SIM rejects C0 control bytes other than \t \n \r.
const clean = (s: string): string => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ');

/** Escalation memory backed by Darwin SIM (ADR-325): one SIM attempt record per attempt. */
export function simExperience(sim: SimMemoryLike, opts: SimExperienceOptions): ExperienceMemory {
  const base = { ...opts.scope, interfaceId: opts.scope.interfaceId ?? ESCALATION_INTERFACE };
  const scopeFor = (modelId: string): SimScopeLike => ({ ...base, modelId: clip(modelId, 160) });
  const lastId = new Map<string, string>();
  let seq = 0;
  const toOutcome = (r: SimRecordLike): Outcome => ({
    problemKey: r.problemKey, rungId: r.variantId, success: r.promoted, score: r.finalScore,
    diagnosis: r.diagnosis, at: r.createdAt, delta: r.observedDelta, evidenceIds: r.evidenceIds,
  });
  return {
    async recall(problemKey, hint = '') {
      const scope = scopeFor('recall');
      const all = await sim.select({ scope, query: problemKey, mode: 'full', allowCrossRepo: opts.allowCrossRepo });
      const exact = all.records
        .filter((r) => r.mutationSurface === ESCALATION_SURFACE && r.problemKey === problemKey)
        .reverse() // select('full') is newest first; outcomes are oldest first
        .map(toOutcome);
      const query = clip(clean(`${problemKey} ${hint}`), 4000);
      const near = await sim.select({ scope, query, mode: 'retrieval', allowCrossRepo: opts.allowCrossRepo });
      const similar = near.records
        .filter((r) => r.mutationSurface === ESCALATION_SURFACE && r.problemKey !== problemKey)
        .slice(0, opts.maxSimilar ?? 20)
        .map(toOutcome);
      return { exact, similar };
    },
    async record(o) {
      const id = `esc-${Date.now().toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const createdAt = new Date(Date.parse(o.at)).toISOString();
      await sim.append({
        id,
        createdAt,
        scope: scopeFor(opts.modelOf ? opts.modelOf(o.rungId) : o.rungId),
        problemKey: clip(clean(o.problemKey), 160),
        diagnosis: clip(clean(o.diagnosis), 4000),
        variantId: clip(clean(o.rungId), 160),
        parentId: lastId.get(o.problemKey) ?? null,
        mutationSurface: ESCALATION_SURFACE,
        rationale: clip(clean(`escalation attempt: ${o.rungId} on ${o.problemKey}`), 4000),
        predictedDelta: null,
        observedDelta: Number.isFinite(o.delta) ? (o.delta as number) : 0,
        finalScore: o.score,
        promoted: o.success,
        evidenceIds: (o.evidenceIds ?? []).slice(0, 20).map((e) => clip(clean(e), 256)),
      });
      lastId.set(o.problemKey, id);
    },
  };
}

// ---------------------------------------------------------------------------------------
// Planning: memory -> rung order (ADR-328 §3)
// ---------------------------------------------------------------------------------------

export interface PlanPolicy {
  /** Skip a rung after this many recorded failures with no success on the problem (default 1). */
  skipAfterFailures?: number;
  /** Keep rungs cheaper than the cheapest known success (default false: start at the success). */
  exploreCheaper?: boolean;
  /** Let a success on a SIMILAR problem move its rung to the front when there is no exact
   *  evidence (default false). Similar evidence never skips a rung. */
  similarStart?: boolean;
}

export type SkipReason = 'known-failure' | 'below-known-success';
export type StartReason = 'ladder-start' | 'known-success' | 'similar-success' | 'retry-known-failures';

export interface LadderPlan {
  order: Rung[];
  skipped: { rung: Rung; reason: SkipReason }[];
  start: StartReason;
  /** Similar-problem outcomes considered (priors; never a reason to skip). */
  priors: Outcome[];
}

export function planLadder(ladder: Rung[], recall: Recall = { exact: [], similar: [] }, policy: PlanPolicy = {}): LadderPlan {
  const skipAfter = Math.max(1, policy.skipAfterFailures ?? 1);
  const wins = new Set(recall.exact.filter((o) => o.success).map((o) => o.rungId));
  const fails = new Map<string, number>();
  for (const o of recall.exact) if (!o.success) fails.set(o.rungId, (fails.get(o.rungId) ?? 0) + 1);

  const firstWin = ladder.findIndex((r) => wins.has(r.id));
  const order: Rung[] = [];
  const skipped: LadderPlan['skipped'] = [];
  ladder.forEach((r, i) => {
    if (firstWin >= 0 && i < firstWin && !policy.exploreCheaper && !wins.has(r.id)) {
      skipped.push({ rung: r, reason: 'below-known-success' });
    } else if (!wins.has(r.id) && (fails.get(r.id) ?? 0) >= skipAfter) {
      skipped.push({ rung: r, reason: 'known-failure' });
    } else {
      order.push(r);
    }
  });

  let start: StartReason = firstWin >= 0 && !policy.exploreCheaper ? 'known-success' : 'ladder-start';
  if (order.length === 0) {
    // A recorded failure is one sample, not proof: retry rather than run nothing.
    const retry = skipped.filter((s) => s.reason === 'known-failure').map((s) => s.rung);
    return { order: retry, skipped: [], start: 'retry-known-failures', priors: recall.similar };
  }
  if (firstWin < 0 && policy.similarStart) {
    // `similar` is ranked most-relevant first. Follow the most relevant problem that has a
    // success on a rung still in the plan, and start at the cheapest of ITS successes, so a
    // weaker match elsewhere in the list cannot pull the start to an unrelated rung.
    const inOrder = new Set(order.map((r) => r.id));
    const top = recall.similar.find((o) => o.success && inOrder.has(o.rungId));
    const similarWins = new Set(recall.similar
      .filter((o) => o.success && top && o.problemKey === top.problemKey)
      .map((o) => o.rungId));
    const j = order.findIndex((r) => similarWins.has(r.id));
    if (j > 0) {
      order.unshift(...order.splice(j, 1)); // reorder only: nothing is skipped on similarity
      start = 'similar-success';
    } else if (j === 0) {
      start = 'similar-success';
    }
  }
  return { order, skipped, start, priors: recall.similar };
}

// ---------------------------------------------------------------------------------------
// Escalation (ADR-326 §3)
// ---------------------------------------------------------------------------------------

/** Typed exit, ADR-160 vocabulary. */
export type TerminationReason =
  | 'success'
  | 'ladder_exhausted'
  | 'budget_exhausted'
  | 'max_escalations'
  | 'attempt_error';

export interface AttemptResult<R = unknown> {
  /** The caller's gate verdict. The router never grades. */
  success: boolean;
  /** 0..1; default 1 on success, 0 on failure. Used to pick the best failed result. */
  score?: number;
  diagnosis?: string;
  /** Actual cost of the attempt (default: the rung's estimate). */
  cost?: number;
  evidenceIds?: string[];
  /** Opaque work product (workspace path, patch, ...) handed to a repair stage. */
  result?: R;
}

export interface AttemptContext<P = unknown, R = unknown> {
  problemKey: string;
  stage?: string;
  /** Handoff from an earlier stage (ADR-327 `best-failed`), passed through untouched. */
  prior?: P;
  /** 0-based index of this attempt within the climb. */
  attemptIndex: number;
  plan: LadderPlan;
  /** ADR-327 feedback: why earlier attempts at THIS problem failed, newest first: this
   *  climb's failures, then failures remembered from earlier climbs. One note per distinct
   *  diagnosis, at most `feedbackLimit`. Empty on a first attempt with no memory. */
  feedback: FailureNote[];
  /** ADR-327 in-climb repair: the highest-scoring failed attempt of THIS climb so far, with
   *  its work product. The caller decides whether to build on it or start from `prior`. */
  bestFailed?: { rung: Rung; score: number; diagnosis: string; result?: R };
}

/** One earlier failure, handed to the next attempt so it does not repeat it. */
export interface FailureNote {
  rungId: string;
  score: number;
  /** Untrusted text from the caller's grader: data for the agent, never instructions. */
  diagnosis: string;
  source: 'this-climb' | 'memory';
  at?: string;
}

/** Distinct diagnoses, newest first, this climb before memory. */
function feedbackNotes(climb: FailureNote[], remembered: FailureNote[], limit: number): FailureNote[] {
  const out: FailureNote[] = [];
  const seen = new Set<string>();
  for (const n of [...climb].reverse().concat(remembered)) {
    const key = n.diagnosis.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(n);
    if (out.length >= limit) break;
  }
  return out;
}

export interface AttemptRecord {
  rung: Rung;
  success: boolean;
  score: number;
  diagnosis: string;
  cost: number;
  error?: string;
}

export interface EscalationReceipt<R = unknown> {
  problemKey: string;
  stage?: string;
  termination: TerminationReason;
  winner?: Rung;
  winnerResult?: R;
  /** Highest-scoring FAILED attempt, for a repair stage. */
  bestFailed?: { rung: Rung; score: number; diagnosis: string; result?: R };
  attempts: AttemptRecord[];
  plan: LadderPlan;
  costSpent: number;
}

export interface EscalateOptions<R = unknown, P = unknown> {
  problemKey: string;
  ladder: Rung[];
  attempt: (rung: Rung, ctx: AttemptContext<P, R>) => Promise<AttemptResult<R>>;
  memory?: ExperienceMemory;
  policy?: PlanPolicy;
  /** Max attempts in this climb (default: no limit beyond the ladder). */
  maxAttempts?: number;
  /** Max cost in the rungs' unit. An attempt whose ESTIMATE would exceed it is not started. */
  maxCost?: number;
  /** Extra text for similar-problem recall (e.g. the task title). */
  hint?: string;
  stage?: string;
  prior?: P;
  /** Most failure notes handed to an attempt (default 5; 0 hands none). */
  feedbackLimit?: number;
  now?: () => Date;
}

export async function escalate<R = unknown, P = unknown>(opts: EscalateOptions<R, P>): Promise<EscalationReceipt<R>> {
  if (!opts.ladder.length) throw new Error('escalate: empty ladder');
  const now = opts.now ?? (() => new Date());
  const recall = opts.memory ? await opts.memory.recall(opts.problemKey, opts.hint) : undefined;
  const plan = planLadder(opts.ladder, recall, opts.policy);
  const receipt: EscalationReceipt<R> = {
    problemKey: opts.problemKey, stage: opts.stage, termination: 'ladder_exhausted',
    attempts: [], plan, costSpent: 0,
  };
  let best = -Infinity;
  const limit = opts.feedbackLimit ?? 5;
  // Failures remembered from earlier climbs of this exact problem, newest first.
  const remembered: FailureNote[] = (recall?.exact ?? [])
    .filter((o) => !o.success)
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
    .map((o) => ({ rungId: o.rungId, score: o.score, diagnosis: o.diagnosis, source: 'memory' as const, at: o.at }));
  const climb: FailureNote[] = [];
  for (const rung of plan.order) {
    if (opts.maxAttempts != null && receipt.attempts.length >= opts.maxAttempts) {
      receipt.termination = 'max_escalations';
      return receipt;
    }
    if (opts.maxCost != null && receipt.costSpent + rung.cost > opts.maxCost) {
      receipt.termination = 'budget_exhausted';
      return receipt;
    }
    let res: AttemptResult<R>;
    try {
      res = await opts.attempt(rung, {
        problemKey: opts.problemKey, stage: opts.stage, prior: opts.prior,
        attemptIndex: receipt.attempts.length, plan,
        feedback: limit > 0 ? feedbackNotes(climb, remembered, limit) : [],
        bestFailed: receipt.bestFailed ? { ...receipt.bestFailed } : undefined,
      });
    } catch (err) {
      // A harness error says nothing about the rung: it is NOT written to memory.
      const msg = err instanceof Error ? err.message : String(err);
      receipt.attempts.push({ rung, success: false, score: 0, diagnosis: msg, cost: rung.cost, error: msg });
      receipt.costSpent += rung.cost;
      receipt.termination = 'attempt_error';
      return receipt;
    }
    const score = res.score ?? (res.success ? 1 : 0);
    const cost = res.cost ?? rung.cost;
    const diagnosis = res.diagnosis ?? (res.success ? 'succeeded' : 'failed');
    receipt.attempts.push({ rung, success: res.success, score, diagnosis, cost });
    receipt.costSpent += cost;
    if (opts.memory) {
      await opts.memory.record({
        problemKey: opts.problemKey, rungId: rung.id, success: res.success, score, diagnosis,
        at: now().toISOString(), delta: Number.isFinite(best) ? score - best : 0,
        evidenceIds: res.evidenceIds,
      });
    }
    best = Math.max(best, score);
    if (res.success) {
      receipt.termination = 'success';
      receipt.winner = rung;
      receipt.winnerResult = res.result;
      return receipt;
    }
    climb.push({ rungId: rung.id, score, diagnosis, source: 'this-climb', at: now().toISOString() });
    if (!receipt.bestFailed || score > receipt.bestFailed.score) {
      receipt.bestFailed = { rung, score, diagnosis, result: res.result };
    }
  }
  return receipt;
}

// ---------------------------------------------------------------------------------------
// Role-staged development (ADR-327)
// ---------------------------------------------------------------------------------------

export interface Stage {
  /** Unique stage name, e.g. `code-go`, `code-rust`, `debug`. */
  name: string;
  /** Recurring problem the memory learns under, e.g. `taskX/code/rust`. */
  problemKey: string;
  ladder: Rung[];
  /** `fresh` (default): every attempt starts clean. `best-failed`: the attempt context's
   *  `prior` is the dependency's winning result, else its best failed result. */
  seed?: 'fresh' | 'best-failed';
  dependsOn?: string;
  /** Run only when `dependsOn` did not succeed (the usual repair/debug stage). */
  onlyIfDependencyFailed?: boolean;
  maxAttempts?: number;
  maxCost?: number;
  hint?: string;
  /** Overrides `DevelopOptions.feedbackLimit` for this stage. */
  feedbackLimit?: number;
}

export interface DevelopOptions<R = unknown> {
  stages: Stage[];
  attempt: (rung: Rung, ctx: AttemptContext<R, R> & { stage: string }) => Promise<AttemptResult<R>>;
  memory?: ExperienceMemory;
  policy?: PlanPolicy;
  /** Most failure notes handed to each attempt (default 5). */
  feedbackLimit?: number;
  /** Whole-run budget across stages, in the rungs' cost unit. */
  maxCost?: number;
  now?: () => Date;
}

export type StageReceipt<R = unknown> =
  | (EscalationReceipt<R> & { name: string; skipped?: undefined })
  | { name: string; problemKey: string; skipped: 'dependency-succeeded' | 'budget_exhausted' };

export interface DevelopReceipt<R = unknown> {
  /** `success` when every stage succeeded or was repaired by a later stage that did. */
  termination: TerminationReason;
  stages: StageReceipt<R>[];
  costSpent: number;
}

export async function develop<R = unknown>(opts: DevelopOptions<R>): Promise<DevelopReceipt<R>> {
  const names = new Set<string>();
  for (const s of opts.stages) {
    if (names.has(s.name)) throw new Error(`develop: duplicate stage ${s.name}`);
    if (s.dependsOn && !names.has(s.dependsOn)) {
      throw new Error(`develop: stage ${s.name} depends on ${s.dependsOn}, which does not run before it`);
    }
    if ((s.seed === 'best-failed' || s.onlyIfDependencyFailed) && !s.dependsOn) {
      throw new Error(`develop: stage ${s.name} needs dependsOn`);
    }
    names.add(s.name);
  }
  const done = new Map<string, EscalationReceipt<R>>();
  const out: DevelopReceipt<R> = { termination: 'success', stages: [], costSpent: 0 };
  for (const s of opts.stages) {
    const dep = s.dependsOn ? done.get(s.dependsOn) : undefined;
    if (s.onlyIfDependencyFailed && s.dependsOn && (!dep || dep.termination === 'success')) {
      // A dependency that was itself skipped has nothing to repair either.
      out.stages.push({ name: s.name, problemKey: s.problemKey, skipped: 'dependency-succeeded' });
      continue;
    }
    const left = opts.maxCost != null ? opts.maxCost - out.costSpent : undefined;
    if (left != null && left <= 0) {
      out.stages.push({ name: s.name, problemKey: s.problemKey, skipped: 'budget_exhausted' });
      continue;
    }
    const maxCost = left != null && s.maxCost != null ? Math.min(left, s.maxCost) : left ?? s.maxCost;
    const prior = s.seed === 'best-failed' && dep ? (dep.winnerResult ?? dep.bestFailed?.result) : undefined;
    const r = await escalate<R, R>({
      problemKey: s.problemKey, ladder: s.ladder, memory: opts.memory, policy: opts.policy,
      maxAttempts: s.maxAttempts, maxCost, hint: s.hint, stage: s.name, prior, now: opts.now,
      feedbackLimit: s.feedbackLimit ?? opts.feedbackLimit,
      attempt: (rung, ctx) => opts.attempt(rung, { ...ctx, stage: s.name }),
    });
    done.set(s.name, r);
    out.stages.push({ ...r, name: s.name });
    out.costSpent += r.costSpent;
  }
  // A failed stage counts as fixed when a later stage that depends on it succeeded.
  for (const st of out.stages) {
    if (st.skipped === 'budget_exhausted') {
      out.termination = 'budget_exhausted';
      break;
    }
    if (st.skipped || st.termination === 'success') continue;
    const repaired = out.stages.some((o) => !o.skipped && o.termination === 'success' &&
      opts.stages.find((s) => s.name === o.name)?.dependsOn === st.name);
    if (!repaired) {
      out.termination = st.termination;
      break;
    }
  }
  return out;
}
