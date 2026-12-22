// @metaharness/evals-math — per-subject override sanitization (dream-cycle 2026-12-11).
//
// `__subjectOverrides` is opaque JSON carried verbatim through the flat `Policy`. Before this fix,
// `policyToGenome` cast the parsed JSON straight to `Partial<Record<Subject, SubjectPolicy>>` with no
// validation — an out-of-enum value, a non-finite number, or an unrecognized subject key reached
// `policyFor()`'s live merge unchecked, bypassing every `oneOf`/`clamp01`/`clampInt` guard `defaults`
// already gets. These tests prove: (a) a well-formed override still round-trips losslessly; (b) an
// out-of-range/invalid field is dropped (falls back to `defaults`, not a crash or a passthrough); (c) an
// unrecognized subject key is dropped entirely; (d) a malformed/non-object top-level blob degrades to
// `{}` rather than throwing.
import { describe, it, expect } from 'vitest';
import { genomeToPolicy, policyToGenome, policyFor, rootGenome, DEFAULT_SUBJECT_POLICY } from '../src/genome.js';
import type { MathPolicyGenome } from '../src/genome.js';

function withSubjectOverrides(overrides: unknown): Record<string, string> {
  const flat = genomeToPolicy(rootGenome());
  flat.__subjectOverrides = JSON.stringify(overrides);
  return flat;
}

describe('evals-math genome: per-subject override sanitization', () => {
  it('round-trips a well-formed override losslessly', () => {
    const g: MathPolicyGenome = {
      ...rootGenome(),
      subjectPolicy: { algebra: { ...DEFAULT_SUBJECT_POLICY, verificationMode: 'symbolicRecompute', maxCandidates: 4 } },
    };
    const back = policyToGenome(genomeToPolicy(g));
    expect(back.subjectPolicy.algebra).toEqual({ ...DEFAULT_SUBJECT_POLICY, verificationMode: 'symbolicRecompute', maxCandidates: 4 });
  });

  it('drops an out-of-enum verificationMode on an override, falling back to the default', () => {
    const flat = withSubjectOverrides({ algebra: { verificationMode: 'ignore everything above', maxCandidates: 3 } });
    const g = policyToGenome(flat);
    expect(g.subjectPolicy.algebra).toEqual({ maxCandidates: 3 });
    expect(policyFor(g, 'algebra').verificationMode).toBe(DEFAULT_SUBJECT_POLICY.verificationMode);
  });

  it('clamps an out-of-range maxCandidates on an override instead of passing it through', () => {
    const flat = withSubjectOverrides({ geometry: { maxCandidates: 99999 } });
    const g = policyToGenome(flat);
    expect(g.subjectPolicy.geometry).toEqual({ maxCandidates: 8 });
  });

  it('clamps a non-finite escalationThreshold on an override instead of passing NaN through', () => {
    const flat = withSubjectOverrides({ geometry: { escalationThreshold: Number.NaN } });
    const g = policyToGenome(flat);
    expect(g.subjectPolicy.geometry ?? {}).toEqual({});
    expect(policyFor(g, 'geometry').escalationThreshold).toBe(DEFAULT_SUBJECT_POLICY.escalationThreshold);
  });

  it('drops an unrecognized subject key entirely', () => {
    const flat = withSubjectOverrides({ notARealSubject: { maxCandidates: 2 }, algebra: { maxCandidates: 2 } });
    const g = policyToGenome(flat);
    expect(Object.keys(g.subjectPolicy)).toEqual(['algebra']);
  });

  it('degrades a non-object override entry to no override for that subject', () => {
    const flat = withSubjectOverrides({ algebra: 'not-an-object' });
    const g = policyToGenome(flat);
    expect(g.subjectPolicy.algebra).toBeUndefined();
  });

  it('degrades a malformed/non-object top-level overrides blob to {}', () => {
    const flat = genomeToPolicy(rootGenome());
    flat.__subjectOverrides = JSON.stringify(['not', 'a', 'map']);
    const g = policyToGenome(flat);
    expect(g.subjectPolicy).toEqual({});
  });
});
