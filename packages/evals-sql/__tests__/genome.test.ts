// @metaharness/evals-sql — per-query-type override sanitization (dream-cycle 2026-12-11).
//
// `__typeOverrides` is opaque JSON carried verbatim through the flat `Policy`. Before this fix,
// `policyToGenome` cast the parsed JSON straight to `Partial<Record<QueryType, QueryTypePolicy>>` with no
// validation — an out-of-enum value, a non-finite number, or an unrecognized query-type key reached
// `policyFor()`'s live merge unchecked, bypassing every `oneOf`/`clamp01`/`clampInt` guard `defaults`
// already gets. These tests prove: (a) a well-formed override still round-trips losslessly; (b) an
// out-of-range/invalid field is dropped (falls back to `defaults`, not a crash or a passthrough); (c) an
// unrecognized query-type key is dropped entirely; (d) a malformed/non-object top-level blob degrades to
// `{}` rather than throwing.
import { describe, it, expect } from 'vitest';
import { genomeToPolicy, policyToGenome, policyFor, rootGenome, DEFAULT_TYPE_POLICY } from '../src/genome.js';
import type { SqlPolicyGenome } from '../src/genome.js';

function withTypeOverrides(overrides: unknown): Record<string, string> {
  const g = rootGenome();
  const flat = genomeToPolicy(g);
  flat.__typeOverrides = JSON.stringify(overrides);
  return flat;
}

describe('evals-sql genome: per-query-type override sanitization', () => {
  it('round-trips a well-formed override losslessly', () => {
    const g: SqlPolicyGenome = {
      ...rootGenome(),
      typePolicy: { join: { ...DEFAULT_TYPE_POLICY, verificationMode: 'executeCompare', maxCandidates: 4 } },
    };
    const back = policyToGenome(genomeToPolicy(g));
    expect(back.typePolicy.join).toEqual({ ...DEFAULT_TYPE_POLICY, verificationMode: 'executeCompare', maxCandidates: 4 });
  });

  it('drops an out-of-enum verificationMode on an override, falling back to the default', () => {
    const flat = withTypeOverrides({ join: { verificationMode: 'DROP TABLE users', maxCandidates: 3 } });
    const g = policyToGenome(flat);
    expect(g.typePolicy.join).toEqual({ maxCandidates: 3 });
    expect(policyFor(g, 'join').verificationMode).toBe(DEFAULT_TYPE_POLICY.verificationMode);
  });

  it('clamps an out-of-range maxCandidates on an override instead of passing it through', () => {
    const flat = withTypeOverrides({ aggregate: { maxCandidates: 99999 } });
    const g = policyToGenome(flat);
    expect(g.typePolicy.aggregate).toEqual({ maxCandidates: 8 });
  });

  it('clamps a non-finite escalationThreshold on an override instead of passing NaN through', () => {
    const flat = withTypeOverrides({ aggregate: { escalationThreshold: Number.NaN } });
    const g = policyToGenome(flat);
    expect(g.typePolicy.aggregate ?? {}).toEqual({});
    expect(policyFor(g, 'aggregate').escalationThreshold).toBe(DEFAULT_TYPE_POLICY.escalationThreshold);
  });

  it('drops an unrecognized query-type key entirely', () => {
    const flat = withTypeOverrides({ notARealQueryType: { maxCandidates: 2 }, join: { maxCandidates: 2 } });
    const g = policyToGenome(flat);
    expect(Object.keys(g.typePolicy)).toEqual(['join']);
  });

  it('degrades a non-object override entry to no override for that type', () => {
    const flat = withTypeOverrides({ join: 'not-an-object' });
    const g = policyToGenome(flat);
    expect(g.typePolicy.join).toBeUndefined();
  });

  it('degrades a malformed/non-object top-level overrides blob to {}', () => {
    const flat = genomeToPolicy(rootGenome());
    flat.__typeOverrides = JSON.stringify(['not', 'a', 'map']);
    const g = policyToGenome(flat);
    expect(g.typePolicy).toEqual({});
  });
});
