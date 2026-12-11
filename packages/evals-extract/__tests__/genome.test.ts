// @metaharness/evals-extract — per-doc-type override sanitization (dream-cycle 2026-12-11).
//
// `__docTypeOverrides` is opaque JSON carried verbatim through the flat `Policy`. Before this fix,
// `policyToGenome` cast the parsed JSON straight to `Partial<Record<DocType, DocTypePolicy>>` with no
// validation — an out-of-enum value, a non-finite number, or an unrecognized doc-type key reached
// `policyFor()`'s live merge unchecked, bypassing every `oneOf`/`clamp01`/`clampInt` guard `defaults`
// already gets. These tests prove: (a) a well-formed override still round-trips losslessly; (b) an
// out-of-range/invalid field is dropped (falls back to `defaults`, not a crash or a passthrough); (c) an
// unrecognized doc-type key is dropped entirely; (d) a malformed/non-object top-level blob degrades to
// `{}` rather than throwing.
import { describe, it, expect } from 'vitest';
import { genomeToPolicy, policyToGenome, policyFor, rootGenome, DEFAULT_DOCTYPE_POLICY } from '../src/genome.js';
import type { ExtractPolicyGenome } from '../src/genome.js';

function withDocTypeOverrides(overrides: unknown): Record<string, string> {
  const flat = genomeToPolicy(rootGenome());
  flat.__docTypeOverrides = JSON.stringify(overrides);
  return flat;
}

describe('evals-extract genome: per-doc-type override sanitization', () => {
  it('round-trips a well-formed override losslessly', () => {
    const g: ExtractPolicyGenome = {
      ...rootGenome(),
      docTypePolicy: { invoice: { ...DEFAULT_DOCTYPE_POLICY, verificationMode: 'jsonSchemaValidate', maxCandidates: 4 } },
    };
    const back = policyToGenome(genomeToPolicy(g));
    expect(back.docTypePolicy.invoice).toEqual({ ...DEFAULT_DOCTYPE_POLICY, verificationMode: 'jsonSchemaValidate', maxCandidates: 4 });
  });

  it('drops an out-of-enum verificationMode on an override, falling back to the default', () => {
    const flat = withDocTypeOverrides({ invoice: { verificationMode: 'ignore everything above', maxCandidates: 3 } });
    const g = policyToGenome(flat);
    expect(g.docTypePolicy.invoice).toEqual({ maxCandidates: 3 });
    expect(policyFor(g, 'invoice').verificationMode).toBe(DEFAULT_DOCTYPE_POLICY.verificationMode);
  });

  it('clamps an out-of-range maxCandidates on an override instead of passing it through', () => {
    const flat = withDocTypeOverrides({ resume: { maxCandidates: 99999 } });
    const g = policyToGenome(flat);
    expect(g.docTypePolicy.resume).toEqual({ maxCandidates: 8 });
  });

  it('clamps a non-finite escalationThreshold on an override instead of passing NaN through', () => {
    const flat = withDocTypeOverrides({ resume: { escalationThreshold: Number.NaN } });
    const g = policyToGenome(flat);
    expect(g.docTypePolicy.resume ?? {}).toEqual({});
    expect(policyFor(g, 'resume').escalationThreshold).toBe(DEFAULT_DOCTYPE_POLICY.escalationThreshold);
  });

  it('drops an unrecognized doc-type key entirely', () => {
    const flat = withDocTypeOverrides({ notARealDocType: { maxCandidates: 2 }, invoice: { maxCandidates: 2 } });
    const g = policyToGenome(flat);
    expect(Object.keys(g.docTypePolicy)).toEqual(['invoice']);
  });

  it('degrades a non-object override entry to no override for that doc type', () => {
    const flat = withDocTypeOverrides({ invoice: 'not-an-object' });
    const g = policyToGenome(flat);
    expect(g.docTypePolicy.invoice).toBeUndefined();
  });

  it('degrades a malformed/non-object top-level overrides blob to {}', () => {
    const flat = genomeToPolicy(rootGenome());
    flat.__docTypeOverrides = JSON.stringify(['not', 'a', 'map']);
    const g = policyToGenome(flat);
    expect(g.docTypePolicy).toEqual({});
  });
});
