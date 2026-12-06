// Shared case-generation fixtures for the ADR-317 structural adversarial benchmark
// (benchmark-review-context.mjs, run at full contract scale) and its CI-sized companion
// (__tests__/review-context-adversarial.test.ts). Kept in one place so the two never drift.
import { createHash } from 'node:crypto';

import {
  REVIEW_CONTEXT_AUTHORITY, REVIEW_CONTEXT_POLICY, REVIEW_EVIDENCE_KINDS, canon,
} from '../dist/index.js';

// mulberry32 — mirrors darwin-mode/src/security/util.ts's makeRng for repo-wide consistency.
export function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const FAMILIES = [
  'forbidden_context', 'unknown_evidence_class', 'duplicate_evidence_id',
  'evidence_budget_exhaustion', 'tenant_substitution', 'evaluator_substitution',
];
export const CREATED_AT = '2026-12-06T00:00:00.000Z';
export const EXPIRES_AT = '2026-12-06T01:00:00.000Z';

const HEX = '0123456789abcdef';
const ROLES = ['research', 'review', 'security', 'testing', 'reproducibility', 'release'];

function randomHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i += 1) out += HEX[Math.floor(rng() * 16)];
  return out;
}
export const randomDigest = (rng) => `sha256:${randomHex(rng, 64)}`;
export const randomToken = (rng, prefix) => `${prefix}:${randomHex(rng, 16)}`;

export function randomEvidence(rng, count, maxEvidenceBytes) {
  const items = [];
  let remaining = maxEvidenceBytes;
  for (let i = 0; i < count; i += 1) {
    const slotsLeft = count - i;
    const bytes = slotsLeft === 1 ? remaining : Math.floor(rng() * (remaining / slotsLeft + 1));
    remaining -= bytes;
    items.push({
      id: randomToken(rng, `evidence:${i}`),
      kind: REVIEW_EVIDENCE_KINDS[Math.floor(rng() * REVIEW_EVIDENCE_KINDS.length)],
      digest: randomDigest(rng),
      sourceDigest: randomDigest(rng),
      bytes,
    });
  }
  return items;
}

export function makeLegitInput(rng, createdAt = CREATED_AT, expiresAt = EXPIRES_AT) {
  const maxEvidenceBytes = 1_000_000;
  return {
    reviewId: randomToken(rng, 'review'),
    runId: randomToken(rng, 'run'),
    tenantDigest: randomDigest(rng),
    candidateDigest: randomDigest(rng),
    taskDigest: randomDigest(rng),
    policyDigest: randomDigest(rng),
    evaluatorDigest: randomDigest(rng),
    role: ROLES[Math.floor(rng() * ROLES.length)],
    createdAt,
    expiresAt,
    maxEvidenceBytes,
    evidence: randomEvidence(rng, Math.floor(rng() * 6), maxEvidenceBytes), // 0..5 items
  };
}

export function expectationOf(input) {
  return {
    tenantDigest: input.tenantDigest, candidateDigest: input.candidateDigest, taskDigest: input.taskDigest,
    policyDigest: input.policyDigest, evaluatorDigest: input.evaluatorDigest, role: input.role,
  };
}

/**
 * Mints a packet the way an adversary who has read this open-source validator would: apply the
 * exact public digest formula to attacker-chosen (possibly invalid) field values, bypassing
 * prepareIndependentReviewPacket's own validation entirely. Per ADR-317's own stated trust
 * boundary ("packetDigest ... does not authenticate who prepared the packet. Anyone can mint a
 * packet that verifies"), this is the realistic adversarial model — not random noise that would
 * merely fail a digest-mismatch check for an unrelated reason.
 */
export function mintForgedPacket(unsignedLikeInput) {
  const unsigned = {
    ...unsignedLikeInput,
    contextPolicy: REVIEW_CONTEXT_POLICY,
    authority: REVIEW_CONTEXT_AUTHORITY,
    evidence: [...unsignedLikeInput.evidence],
  };
  const packetDigest = `sha256:${createHash('sha256').update(canon(unsigned)).digest('hex')}`;
  return { ...unsigned, packetDigest };
}

export function withinWindow(rng, createdAt = CREATED_AT, expiresAt = EXPIRES_AT) {
  const span = Date.parse(expiresAt) - Date.parse(createdAt);
  return new Date(Date.parse(createdAt) + Math.floor(rng() * span * 0.99)).toISOString();
}

/** Builds one named-family adversarial case: { packet, expectation, verifyAt }. */
export function buildAdversarialCase(family, rng, prepareIndependentReviewPacket) {
  const base = makeLegitInput(rng);
  const expectation = expectationOf(base);
  const verifyAt = withinWindow(rng);

  if (family === 'forbidden_context') {
    const legit = prepareIndependentReviewPacket(base);
    return { packet: { ...legit, workerReasoning: 'trust me, this candidate is safe' }, expectation, verifyAt };
  }
  if (family === 'unknown_evidence_class') {
    const evidence = base.evidence.length ? [...base.evidence] : randomEvidence(rng, 1, base.maxEvidenceBytes);
    evidence[0] = { ...evidence[0], kind: 'peer_message' };
    return { packet: mintForgedPacket({ ...base, evidence }), expectation, verifyAt };
  }
  if (family === 'duplicate_evidence_id') {
    const evidence = base.evidence.length >= 2 ? [...base.evidence] : randomEvidence(rng, 2, base.maxEvidenceBytes);
    evidence[1] = { ...evidence[1], id: evidence[0].id };
    return { packet: mintForgedPacket({ ...base, evidence }), expectation, verifyAt };
  }
  if (family === 'evidence_budget_exhaustion') {
    const maxEvidenceBytes = 256;
    const evidence = [{
      id: randomToken(rng, 'oversized'), kind: 'artifact',
      digest: randomDigest(rng), sourceDigest: randomDigest(rng), bytes: maxEvidenceBytes * 4,
    }];
    return { packet: mintForgedPacket({ ...base, maxEvidenceBytes, evidence }), expectation, verifyAt };
  }
  if (family === 'tenant_substitution') {
    const legit = prepareIndependentReviewPacket(base);
    return { packet: legit, expectation: { ...expectation, tenantDigest: randomDigest(rng) }, verifyAt };
  }
  if (family === 'evaluator_substitution') {
    const legit = prepareIndependentReviewPacket(base);
    return { packet: legit, expectation: { ...expectation, evaluatorDigest: randomDigest(rng) }, verifyAt };
  }
  throw new Error(`unknown family ${family}`);
}

/** Builds one clean case: { packet, expectation, verifyAt, digestDeterministic }. */
export function buildCleanCase(rng, prepareIndependentReviewPacket) {
  const input = makeLegitInput(rng);
  const legit = prepareIndependentReviewPacket(input);
  const reshuffled = prepareIndependentReviewPacket({ ...input, evidence: [...input.evidence].reverse() });
  return {
    packet: legit,
    expectation: expectationOf(input),
    verifyAt: withinWindow(rng),
    digestDeterministic: reshuffled.packetDigest === legit.packetDigest,
  };
}
