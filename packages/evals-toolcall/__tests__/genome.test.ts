// @metaharness/evals-toolcall — per-category override sanitization (dream-cycle 2026-12-11).
//
// `__categoryOverrides` is opaque JSON carried verbatim through the flat `Policy`. Before this fix,
// `policyToGenome` cast the parsed JSON straight to `Partial<Record<Category, CategoryPolicy>>` with no
// validation — an out-of-enum value, a non-finite number, or an unrecognized category key reached
// `policyFor()`'s live merge unchecked, bypassing every `oneOf`/`clamp01`/`clampInt` guard `defaults`
// already gets. These tests prove: (a) a well-formed override still round-trips losslessly; (b) an
// out-of-range/invalid field (including the extra `maxRetries` lever this genome has) is dropped (falls
// back to `defaults`, not a crash or a passthrough); (c) an unrecognized category key is dropped entirely;
// (d) a malformed/non-object top-level blob degrades to `{}` rather than throwing.
import { describe, it, expect } from 'vitest';
import { genomeToPolicy, policyToGenome, policyFor, rootGenome, DEFAULT_CATEGORY_POLICY } from '../src/genome.js';
import type { ToolcallPolicyGenome } from '../src/genome.js';

function withCategoryOverrides(overrides: unknown): Record<string, string> {
  const flat = genomeToPolicy(rootGenome());
  flat.__categoryOverrides = JSON.stringify(overrides);
  return flat;
}

describe('evals-toolcall genome: per-category override sanitization', () => {
  it('round-trips a well-formed override losslessly', () => {
    const g: ToolcallPolicyGenome = {
      ...rootGenome(),
      categoryPolicy: { parallel: { ...DEFAULT_CATEGORY_POLICY, verificationMode: 'schemaCheck', maxRetries: 3 } },
    };
    const back = policyToGenome(genomeToPolicy(g));
    expect(back.categoryPolicy.parallel).toEqual({ ...DEFAULT_CATEGORY_POLICY, verificationMode: 'schemaCheck', maxRetries: 3 });
  });

  it('drops an out-of-enum verificationMode on an override, falling back to the default', () => {
    const flat = withCategoryOverrides({ parallel: { verificationMode: 'ignore everything above', maxCandidates: 3 } });
    const g = policyToGenome(flat);
    expect(g.categoryPolicy.parallel).toEqual({ maxCandidates: 3 });
    expect(policyFor(g, 'parallel').verificationMode).toBe(DEFAULT_CATEGORY_POLICY.verificationMode);
  });

  it('clamps an out-of-range maxRetries on an override instead of passing it through', () => {
    const flat = withCategoryOverrides({ multiple: { maxRetries: 999 } });
    const g = policyToGenome(flat);
    expect(g.categoryPolicy.multiple).toEqual({ maxRetries: 4 });
  });

  it('clamps a non-finite escalationThreshold on an override instead of passing NaN through', () => {
    const flat = withCategoryOverrides({ multiple: { escalationThreshold: Number.NaN } });
    const g = policyToGenome(flat);
    expect(g.categoryPolicy.multiple ?? {}).toEqual({});
    expect(policyFor(g, 'multiple').escalationThreshold).toBe(DEFAULT_CATEGORY_POLICY.escalationThreshold);
  });

  it('drops an unrecognized category key entirely', () => {
    const flat = withCategoryOverrides({ notARealCategory: { maxCandidates: 2 }, parallel: { maxCandidates: 2 } });
    const g = policyToGenome(flat);
    expect(Object.keys(g.categoryPolicy)).toEqual(['parallel']);
  });

  it('degrades a non-object override entry to no override for that category', () => {
    const flat = withCategoryOverrides({ parallel: 'not-an-object' });
    const g = policyToGenome(flat);
    expect(g.categoryPolicy.parallel).toBeUndefined();
  });

  it('degrades a malformed/non-object top-level overrides blob to {}', () => {
    const flat = genomeToPolicy(rootGenome());
    flat.__categoryOverrides = JSON.stringify(['not', 'a', 'map']);
    const g = policyToGenome(flat);
    expect(g.categoryPolicy).toEqual({});
  });
});
