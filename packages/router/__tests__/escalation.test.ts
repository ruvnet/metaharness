// SPDX-License-Identifier: MIT
// ADR-326 (ladder), ADR-327 (role-staged development), ADR-328 (escalation memory in SIM).
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  effortLadder, escalate, develop, planLadder, InMemoryExperience, simExperience,
  ESCALATION_SURFACE, type Rung, type AttemptResult, type Outcome,
} from '../src/index.js';
// The real SIM store, from the sibling package's source (ADR-328 Test Contract).
import { SimMemory, validateSimAttemptInput } from '../../darwin-mode/src/sim-memory.js';

const MODELS = [
  { agent: 'hermes', model: 'qwen-local', efforts: [] as string[], cost: 0 },
  { agent: 'claude-code', model: 'haiku', cost: { low: 1, medium: 2 } },
  { agent: 'claude-code', model: 'opus', cost: { low: 10, medium: 20 } },
];
const ladder = effortLadder(MODELS);
const ids = (rs: Rung[]) => rs.map((r) => r.id);
const at = (i: number) => () => new Date(Date.UTC(2026, 11, 15, 0, 0, i));

/** An attempt function that passes only on the listed rung ids. */
function passOn(...winners: string[]) {
  const calls: string[] = [];
  const fn = async (r: Rung): Promise<AttemptResult<string>> => {
    calls.push(r.id);
    const ok = winners.includes(r.id);
    return { success: ok, score: ok ? 1 : 0.5 + calls.length / 100, diagnosis: ok ? 'passed' : `missing R29 on ${r.id}`, result: `work-of-${r.id}` };
  };
  return { fn, calls };
}

describe('effortLadder (ADR-326)', () => {
  it('puts every effort of a model before the next model; no effort rung for efforts: []', () => {
    expect(ids(ladder)).toEqual([
      'hermes:qwen-local', 'claude-code:haiku@low', 'claude-code:haiku@medium',
      'claude-code:opus@low', 'claude-code:opus@medium',
    ]);
    expect(ladder[0].effort).toBeUndefined();
    expect(ladder[2].cost).toBe(2);
  });

  it("order: 'cost' sorts by cost, stable on ties", () => {
    const r = effortLadder([
      { model: 'b', cost: 5, efforts: ['low'] }, { model: 'a', cost: 1, efforts: ['low', 'high'] },
    ], { order: 'cost' });
    expect(ids(r)).toEqual(['a@low', 'a@high', 'b@low']);
  });

  it('rejects a duplicate rung', () => {
    expect(() => effortLadder([{ model: 'x' }, { model: 'x' }])).toThrow(/duplicate/);
  });
});

describe('escalate (ADR-326)', () => {
  it('stops at the first success and records exactly the attempts made', async () => {
    const { fn, calls } = passOn('claude-code:haiku@medium');
    const r = await escalate({ problemKey: 't/code/rust', ladder, attempt: fn });
    expect(r.termination).toBe('success');
    expect(r.winner?.id).toBe('claude-code:haiku@medium');
    expect(r.winnerResult).toBe('work-of-claude-code:haiku@medium');
    expect(calls).toEqual(['hermes:qwen-local', 'claude-code:haiku@low', 'claude-code:haiku@medium']);
    expect(r.attempts.map((a) => a.success)).toEqual([false, false, true]);
    expect(r.costSpent).toBe(0 + 1 + 2);
  });

  it('ladder_exhausted, with the best failed result kept for repair', async () => {
    const r = await escalate({ problemKey: 'p', ladder, attempt: passOn().fn });
    expect(r.termination).toBe('ladder_exhausted');
    expect(r.attempts).toHaveLength(5);
    expect(r.bestFailed?.rung.id).toBe('claude-code:opus@medium'); // scores rise per call
  });

  it('max_escalations', async () => {
    const r = await escalate({ problemKey: 'p', ladder, attempt: passOn().fn, maxAttempts: 2 });
    expect(r.termination).toBe('max_escalations');
    expect(r.attempts).toHaveLength(2);
  });

  it('budget_exhausted: an attempt whose estimate would exceed the budget is not started', async () => {
    const { fn, calls } = passOn('claude-code:opus@low');
    const r = await escalate({ problemKey: 'p', ladder, attempt: fn, maxCost: 5 });
    expect(r.termination).toBe('budget_exhausted');
    expect(calls).not.toContain('claude-code:opus@low');
    expect(r.costSpent).toBe(3);
  });

  it('attempt_error: a thrown harness error ends the climb and is NOT remembered', async () => {
    const mem = new InMemoryExperience();
    const r = await escalate({
      problemKey: 'p', ladder, memory: mem,
      attempt: async () => { throw new Error('agent CLI crashed'); },
    });
    expect(r.termination).toBe('attempt_error');
    expect(r.attempts[0].error).toBe('agent CLI crashed');
    expect(mem.outcomes).toHaveLength(0);
  });

  it('rejects an empty ladder', async () => {
    await expect(escalate({ problemKey: 'p', ladder: [], attempt: passOn().fn })).rejects.toThrow(/empty/);
  });
});

const out = (rungId: string, success: boolean, problemKey = 'p'): Outcome =>
  ({ problemKey, rungId, success, score: success ? 1 : 0, diagnosis: 'x', at: '2026-12-15T00:00:00.000Z' });

describe('planLadder (ADR-328)', () => {
  it('skips known failures, with reasons', () => {
    const p = planLadder(ladder, { exact: [out('hermes:qwen-local', false)], similar: [] });
    expect(p.order[0].id).toBe('claude-code:haiku@low');
    expect(p.skipped).toEqual([{ rung: ladder[0], reason: 'known-failure' }]);
    expect(p.start).toBe('ladder-start');
  });

  it('starts at the cheapest known success; cheaper rungs are skipped', () => {
    const p = planLadder(ladder, { exact: [out('claude-code:opus@low', true), out('claude-code:haiku@medium', true)], similar: [] });
    expect(p.order[0].id).toBe('claude-code:haiku@medium');
    expect(p.start).toBe('known-success');
    expect(p.skipped.map((s) => s.reason)).toEqual(['below-known-success', 'below-known-success']);
  });

  it('exploreCheaper keeps the cheaper untried rungs', () => {
    const p = planLadder(ladder, { exact: [out('claude-code:opus@low', true)], similar: [] }, { exploreCheaper: true });
    expect(ids(p.order)).toEqual(ids(ladder));
  });

  it('a success is never skipped, even with failures on the same rung', () => {
    const p = planLadder(ladder, { exact: [out('claude-code:haiku@low', false), out('claude-code:haiku@low', true)], similar: [] });
    expect(p.order[0].id).toBe('claude-code:haiku@low');
  });

  it('skipAfterFailures needs that many failures', () => {
    const p = planLadder(ladder, { exact: [out('hermes:qwen-local', false)], similar: [] }, { skipAfterFailures: 2 });
    expect(p.skipped).toHaveLength(0);
  });

  it('similar evidence never skips; with similarStart it only reorders', () => {
    const similar = [out('claude-code:opus@low', true, 'q'), out('hermes:qwen-local', false, 'q')];
    const plain = planLadder(ladder, { exact: [], similar });
    expect(ids(plain.order)).toEqual(ids(ladder));
    expect(plain.priors).toHaveLength(2);
    const moved = planLadder(ladder, { exact: [], similar }, { similarStart: true });
    expect(moved.order[0].id).toBe('claude-code:opus@low');
    expect(moved.order).toHaveLength(ladder.length);
    expect(moved.skipped).toHaveLength(0);
    expect(moved.start).toBe('similar-success');
  });

  it('similarStart follows the MOST relevant problem, then its cheapest success', () => {
    // Ranked: go-problem first (local and haiku both passed there), then a rust problem (opus).
    const similar = [
      out('claude-code:haiku@low', true, 'crud:go'), out('hermes:qwen-local', true, 'crud:go'),
      out('claude-code:opus@low', true, 'crud:rust'),
    ];
    const p = planLadder(ladder, { exact: [], similar }, { similarStart: true });
    expect(p.order[0].id).toBe('hermes:qwen-local');
    const rustFirst = planLadder(ladder, { exact: [], similar: [similar[2], ...similar.slice(0, 2)] }, { similarStart: true });
    expect(rustFirst.order[0].id).toBe('claude-code:opus@low');
  });

  it('falls back to retrying known failures when everything would be skipped', () => {
    const p = planLadder(ladder, { exact: ladder.map((r) => out(r.id, false)), similar: [] });
    expect(p.start).toBe('retry-known-failures');
    expect(ids(p.order)).toEqual(ids(ladder));
  });
});

describe('escalate with memory: learning during the task (ADR-328)', () => {
  it("a second climb of the same problem starts at the first climb's winner", async () => {
    const mem = new InMemoryExperience();
    const first = passOn('claude-code:haiku@medium');
    await escalate({ problemKey: 't/code/rust', ladder, attempt: first.fn, memory: mem, now: at(1) });
    expect(mem.outcomes.map((o) => o.success)).toEqual([false, false, true]);
    const second = passOn('claude-code:haiku@medium');
    const r = await escalate({ problemKey: 't/code/rust', ladder, attempt: second.fn, memory: mem, now: at(2) });
    expect(second.calls).toEqual(['claude-code:haiku@medium']);
    expect(r.plan.start).toBe('known-success');
  });

  it('records the delta against the best earlier score in the climb', async () => {
    const mem = new InMemoryExperience();
    await escalate({ problemKey: 'p', ladder: ladder.slice(0, 2), attempt: passOn().fn, memory: mem });
    expect(mem.outcomes[0].delta).toBe(0);
    expect(mem.outcomes[1].delta).toBeCloseTo(0.01);
  });
});

describe('feedback: each attempt learns why earlier ones failed (ADR-327)', () => {
  /** Fails with a fixed diagnosis per rung; records each attempt's context. */
  function failWith(diag: (id: string) => string, winner?: string) {
    const ctxs: { rung: string; feedback: string[]; sources: string[]; best?: string; bestResult?: string }[] = [];
    const fn = async (r: Rung, ctx: any): Promise<AttemptResult<string>> => {
      ctxs.push({ rung: r.id, feedback: ctx.feedback.map((n: any) => n.diagnosis), sources: ctx.feedback.map((n: any) => n.source),
        best: ctx.bestFailed?.rung.id, bestResult: ctx.bestFailed?.result });
      const ok = r.id === winner;
      return { success: ok, score: ok ? 1 : 0.5 + ctxs.length / 100, diagnosis: ok ? 'passed' : diag(r.id), result: `work-of-${r.id}` };
    };
    return { fn, ctxs };
  }

  it('hands this climb\'s failures, newest first, and the best failed work to the next attempt', async () => {
    const { fn, ctxs } = failWith((id) => `missed R25 on ${id}`, 'claude-code:haiku@medium');
    await escalate({ problemKey: 'p', ladder, attempt: fn });
    expect(ctxs[0].feedback).toEqual([]);
    expect(ctxs[0].best).toBeUndefined();
    expect(ctxs[2].feedback).toEqual(['missed R25 on claude-code:haiku@low', 'missed R25 on hermes:qwen-local']);
    expect(ctxs[2].best).toBe('claude-code:haiku@low');
    expect(ctxs[2].bestResult).toBe('work-of-claude-code:haiku@low');
  });

  it('one note per distinct diagnosis, capped by feedbackLimit', async () => {
    const { fn, ctxs } = failWith(() => 'the same R25 clause');
    await escalate({ problemKey: 'p', ladder, attempt: fn, feedbackLimit: 2 });
    expect(ctxs[4].feedback).toEqual(['the same R25 clause']);
    const many = failWith((id) => id);
    await escalate({ problemKey: 'p', ladder, attempt: many.fn, feedbackLimit: 2 });
    expect(many.ctxs[4].feedback).toHaveLength(2);
    const none = failWith((id) => id);
    await escalate({ problemKey: 'p', ladder, attempt: none.fn, feedbackLimit: 0 });
    expect(none.ctxs[4].feedback).toEqual([]);
  });

  it('a later climb starts with the failures remembered from earlier ones', async () => {
    const mem = new InMemoryExperience();
    await escalate({ problemKey: 'p', ladder: ladder.slice(0, 2), attempt: failWith((id) => `old miss ${id}`).fn, memory: mem, now: at(1) });
    const second = failWith(() => 'new miss', 'claude-code:opus@low');
    await escalate({ problemKey: 'p', ladder, attempt: second.fn, memory: mem, now: at(2) });
    // the two known failures are skipped, so the first attempt is haiku@medium -- and it is told why they failed
    expect(second.ctxs[0].rung).toBe('claude-code:haiku@medium');
    expect(second.ctxs[0].feedback.sort()).toEqual(['old miss claude-code:haiku@low', 'old miss hermes:qwen-local']);
    expect(second.ctxs[0].sources).toEqual(['memory', 'memory']);
    expect(second.ctxs[1].feedback[0]).toBe('new miss');
    expect(second.ctxs[1].sources[0]).toBe('this-climb');
  });

  it('develop passes feedbackLimit through per stage', async () => {
    const seen: number[] = [];
    await develop<string>({
      stages: [{ name: 's', problemKey: 'p', ladder: ladder.slice(0, 3), feedbackLimit: 1 }],
      feedbackLimit: 5,
      attempt: async (_r, ctx) => { seen.push(ctx.feedback.length); return { success: false, diagnosis: `d${ctx.attemptIndex}` }; },
    });
    expect(seen).toEqual([0, 1, 1]);
  });
});

describe('develop (ADR-327)', () => {
  const go = effortLadder([MODELS[0], MODELS[1]]);
  const rust = effortLadder([MODELS[1], MODELS[2]]);
  const debug = effortLadder([MODELS[2]], { efforts: ['medium', 'high'] });

  it('runs stages in order; a debug stage gets the best failed work of its dependency', async () => {
    const seen: { stage: string; rung: string; prior?: string }[] = [];
    const r = await develop<string>({
      stages: [
        { name: 'code-go', problemKey: 't/code/go', ladder: go },
        { name: 'code-rust', problemKey: 't/code/rust', ladder: rust, maxAttempts: 2 },
        { name: 'debug', problemKey: 't/debug', ladder: debug, seed: 'best-failed', dependsOn: 'code-rust', onlyIfDependencyFailed: true },
      ],
      attempt: async (rung, ctx) => {
        seen.push({ stage: ctx.stage, rung: rung.id, prior: ctx.prior });
        const ok = rung.id === 'hermes:qwen-local' || rung.id === 'claude-code:opus@high';
        return { success: ok, score: ctx.attemptIndex / 10, result: `${ctx.stage}:${rung.id}` };
      },
    });
    expect(seen.map((s) => s.stage)).toEqual(['code-go', 'code-rust', 'code-rust', 'debug', 'debug']);
    expect(seen.filter((s) => s.stage === 'debug').every((s) => s.prior === 'code-rust:claude-code:haiku@medium')).toBe(true);
    expect(r.termination).toBe('success'); // code-rust failed but debug repaired it
  });

  it('skips a debug stage whose dependency succeeded', async () => {
    const r = await develop({
      stages: [
        { name: 'code-rust', problemKey: 't/code/rust', ladder: rust },
        { name: 'debug', problemKey: 't/debug', ladder: debug, dependsOn: 'code-rust', onlyIfDependencyFailed: true },
      ],
      attempt: async () => ({ success: true }),
    });
    expect(r.stages[1]).toEqual({ name: 'debug', problemKey: 't/debug', skipped: 'dependency-succeeded' });
    expect(r.termination).toBe('success');
  });

  it('an unrepaired failure is the overall termination', async () => {
    const r = await develop({
      stages: [{ name: 'code-rust', problemKey: 't/code/rust', ladder: rust }],
      attempt: async () => ({ success: false }),
    });
    expect(r.termination).toBe('ladder_exhausted');
  });

  it('the whole-run budget stops later stages', async () => {
    const r = await develop({
      stages: [
        { name: 'a', problemKey: 'a', ladder: rust },
        { name: 'b', problemKey: 'b', ladder: rust },
      ],
      maxCost: 3,
      attempt: async () => ({ success: false }),
    });
    expect(r.stages[1]).toMatchObject({ name: 'b', skipped: 'budget_exhausted' });
    expect(r.costSpent).toBe(3);
    expect(r.termination).toBe('budget_exhausted');
  });

  it('rejects a stage that depends on a later or missing stage', async () => {
    await expect(develop({
      stages: [{ name: 'debug', problemKey: 'd', ladder: debug, dependsOn: 'code', seed: 'best-failed' }],
      attempt: async () => ({ success: true }),
    })).rejects.toThrow(/does not run before/);
  });
});

describe('simExperience over a real Darwin SimMemory (ADR-328)', () => {
  const scope = { ownerId: 'o', repoId: 'r', benchmarkId: 'retort', harnessVersion: '1' };

  it('round-trips attempts through append/select and splits exact from similar recall', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'esc-sim-')), 'sim.json');
    const sim = new SimMemory(file);
    const mem = simExperience(sim, { scope, modelOf: (id) => id.split(':').pop()!.split('@')[0] });

    const first = passOn('claude-code:haiku@medium');
    await escalate({ problemKey: 'plaus/code/rust', ladder, attempt: first.fn, memory: mem, now: at(1) });
    await escalate({ problemKey: 'plaus/code/lean', ladder, attempt: passOn('claude-code:opus@low').fn, memory: mem, now: at(2) });

    const stored = sim.all();
    expect(stored).toHaveLength(3 + 4);
    for (const rec of stored) {
      const { hash: _h, previousHash: _p, ...input } = rec;
      expect(() => validateSimAttemptInput(input)).not.toThrow();
      expect(rec.mutationSurface).toBe(ESCALATION_SURFACE);
    }
    expect(stored[1].parentId).toBe(stored[0].id);
    expect(stored[0].scope.modelId).toBe('qwen-local');
    expect(stored[0].diagnosis).toContain('missing R29');

    // Reload from disk: a fresh process sees the same memory.
    const again = simExperience(new SimMemory(file), { scope });
    const rc = await again.recall('plaus/code/rust', 'missing R29');
    expect(rc.exact.map((o) => [o.rungId, o.success])).toEqual([
      ['hermes:qwen-local', false], ['claude-code:haiku@low', false], ['claude-code:haiku@medium', true],
    ]);
    expect(rc.similar.length).toBeGreaterThan(0);
    expect(rc.similar.every((o) => o.problemKey === 'plaus/code/lean')).toBe(true);

    const second = passOn('claude-code:haiku@medium');
    await escalate({ problemKey: 'plaus/code/rust', ladder, attempt: second.fn, memory: again, now: at(3) });
    expect(second.calls).toEqual(['claude-code:haiku@medium']);
  });

  it('another repo cannot see the records without allowCrossRepo', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'esc-sim-')), 'sim.json');
    const sim = new SimMemory(file);
    await simExperience(sim, { scope }).record(out('claude-code:opus@low', true));
    const other = await simExperience(sim, { scope: { ...scope, repoId: 'other' } }).recall('p');
    expect(other.exact).toHaveLength(0);
    const shared = await simExperience(sim, { scope: { ...scope, repoId: 'other' }, allowCrossRepo: true }).recall('p');
    expect(shared.exact).toHaveLength(1);
  });
});
