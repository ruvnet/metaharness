// @metaharness/evals-math — the MATH POLICY GENOME.
//
// The genome is deliberately small, typed, and auditable. The flywheel evolves the HARNESS POLICY that
// decides how to answer/verify/route/abstain/calibrate — NOT the model. Models, grader, and the private
// holdout are frozen; only this genome mutates. Arbitrary prose mutation is how you get benchmark
// superstition, so EVERY lever is a bounded enum or a clamped number — never free text.
//
// The flywheel's engine evolves a FLAT `Policy` (Record<string,string>), one lever per generation. So the
// typed genome round-trips through a flat string projection (`genomeToPolicy` / `policyToGenome`). The flat
// keys ARE the mutation classes.

/** Answer shapes a math word-problem answer takes. Chosen per subject; drives the normalizer + verifier.
 *  All are numeric-family — GSM8K answers are numbers, so exact-match after numeric normalization is the
 *  primary metric. `expression` covers closed-forms; `units` covers answers that carry a physical unit. */
export const ANSWER_FORMATS = ['integer', 'decimal', 'fraction', 'expression', 'units'] as const;
export type AnswerFormat = (typeof ANSWER_FORMATS)[number];

/** How a candidate answer is verified. NOT a generic "critic says yes" (ADR-226: read-only advice = 0
 *  marginal resolves at 5.4x cost). Real, mostly-deterministic checks; `none` is the cheap default.
 *  `symbolicRecompute` — re-derive/re-evaluate the arithmetic and compare — is the big recoverable bucket. */
export const VERIFICATION_MODES = ['none', 'symbolicRecompute', 'unitCheck', 'multiSolver', 'rangeSanity'] as const;
export type VerificationMode = (typeof VERIFICATION_MODES)[number];

/** How confidence is derived — feeds escalation + abstention. */
export const CONFIDENCE_RULES = ['logprob', 'selfConsistency', 'verifierAgreement', 'hybrid'] as const;
export type ConfidenceRule = (typeof CONFIDENCE_RULES)[number];

/** Bounded solver-prompt STYLES (not free prose). This is the schema that keeps mutation boring.
 *  `chain-of-thought` is the GSM8K workhorse; `verify-then-answer` folds the recompute step into the prompt. */
export const SOLVER_STYLES = ['direct', 'chain-of-thought', 'answer-first', 'verify-then-answer'] as const;
export type SolverStyle = (typeof SOLVER_STYLES)[number];

/** The math subtopics GSM8K-style problems span. The classifier maps a question to one of these; the
 *  verifier stack is chosen per subject. Kept fixed + small on purpose (a mutable taxonomy is a leakage
 *  surface). */
export const SUBJECTS = [
  'arithmetic', 'algebra', 'geometry', 'numbertheory', 'combinatorics', 'wordproblem', 'calculus', 'other',
] as const;
export type Subject = (typeof SUBJECTS)[number];

export interface SubjectPolicy {
  solverStyle: SolverStyle;
  answerFormat: AnswerFormat;
  verificationMode: VerificationMode;
  /** Escalate to a stronger pass when confidence < this. [0,1]. */
  escalationThreshold: number;
  /** Max candidate answers to sample for self-consistency. [1,8]. */
  maxCandidates: number;
  confidenceRule: ConfidenceRule;
  /** Abstain (return no answer) when final confidence < this. [0,1]. Abstention counts as a no-op. */
  abstainThreshold: number;
}

export interface GlobalPolicy {
  normalizeFinalAnswer: boolean;
  requireAnswerOnly: boolean;
  allowToolUse: boolean;
  maxCostPerQuestionUsd: number;
  maxLatencyMs: number;
}

export interface MathPolicyGenome {
  /** Per-subject overrides. A missing subject falls back to `defaults`. */
  subjectPolicy: Partial<Record<Subject, SubjectPolicy>>;
  /** The default subject policy — what most levers actually tune (subject overrides layer on top). */
  defaults: SubjectPolicy;
  global: GlobalPolicy;
}

/** The mutation CLASSES — each is one flat lever the flywheel may evolve. Bias future proposals toward the
 *  classes that actually promote (tracked in MutationStats). */
export const MUTATION_CLASSES = [
  'solverStyle',
  'answerFormat',
  'verificationMode',
  'escalationThreshold',
  'maxCandidates',
  'confidenceRule',
  'abstainThreshold',
  'normalizeFinalAnswer',
  'requireAnswerOnly',
  'maxCostPerQuestionUsd',
] as const;
export type MutationClass = (typeof MUTATION_CLASSES)[number];

export const DEFAULT_SUBJECT_POLICY: SubjectPolicy = {
  solverStyle: 'direct',
  answerFormat: 'integer',
  verificationMode: 'none',
  escalationThreshold: 0.5,
  maxCandidates: 1,
  confidenceRule: 'logprob',
  abstainThreshold: 0.15,
};

export const DEFAULT_GLOBAL_POLICY: GlobalPolicy = {
  normalizeFinalAnswer: true,
  requireAnswerOnly: true,
  allowToolUse: false,
  maxCostPerQuestionUsd: 0.05,
  maxLatencyMs: 60000,
};

/** The gen-0 root genome — the immutable baseline every promotion chains back to. */
export function rootGenome(): MathPolicyGenome {
  return { subjectPolicy: {}, defaults: { ...DEFAULT_SUBJECT_POLICY }, global: { ...DEFAULT_GLOBAL_POLICY } };
}

/** Resolve the effective SubjectPolicy for a subject (subject override on top of defaults). */
export function policyFor(genome: MathPolicyGenome, subject: Subject): SubjectPolicy {
  return { ...genome.defaults, ...(genome.subjectPolicy[subject] ?? {}) };
}

// ── flat <-> typed projection (the flywheel evolves the flat form) ────────────────────────────────────
// The flat levers tune the `defaults` block + the `global` block. Subject overrides are carried verbatim in
// a single JSON lever so the round-trip is lossless without exploding the mutation surface.

export function genomeToPolicy(g: MathPolicyGenome): Record<string, string> {
  return {
    solverStyle: g.defaults.solverStyle,
    answerFormat: g.defaults.answerFormat,
    verificationMode: g.defaults.verificationMode,
    escalationThreshold: String(g.defaults.escalationThreshold),
    maxCandidates: String(g.defaults.maxCandidates),
    confidenceRule: g.defaults.confidenceRule,
    abstainThreshold: String(g.defaults.abstainThreshold),
    normalizeFinalAnswer: String(g.global.normalizeFinalAnswer),
    requireAnswerOnly: String(g.global.requireAnswerOnly),
    maxCostPerQuestionUsd: String(g.global.maxCostPerQuestionUsd),
    // opaque carry-throughs (not mutated as classes)
    __subjectOverrides: JSON.stringify(g.subjectPolicy),
    __allowToolUse: String(g.global.allowToolUse),
    __maxLatencyMs: String(g.global.maxLatencyMs),
  };
}

export function policyToGenome(p: Record<string, string>): MathPolicyGenome {
  const num = (v: string | undefined, d: number) => (v === undefined || Number.isNaN(Number(v)) ? d : Number(v));
  const bool = (v: string | undefined, d: boolean) => (v === undefined ? d : v === 'true');
  const oneOf = <T extends readonly string[]>(arr: T, v: string | undefined, d: T[number]): T[number] =>
    (arr as readonly string[]).includes(v ?? '') ? (v as T[number]) : d;
  let rawSubjectOverrides: unknown = {};
  try { rawSubjectOverrides = p.__subjectOverrides ? JSON.parse(p.__subjectOverrides) : {}; } catch { rawSubjectOverrides = {}; }
  return {
    subjectPolicy: sanitizeSubjectOverrides(rawSubjectOverrides),
    defaults: {
      solverStyle: oneOf(SOLVER_STYLES, p.solverStyle, DEFAULT_SUBJECT_POLICY.solverStyle),
      answerFormat: oneOf(ANSWER_FORMATS, p.answerFormat, DEFAULT_SUBJECT_POLICY.answerFormat),
      verificationMode: oneOf(VERIFICATION_MODES, p.verificationMode, DEFAULT_SUBJECT_POLICY.verificationMode),
      escalationThreshold: clamp01(num(p.escalationThreshold, DEFAULT_SUBJECT_POLICY.escalationThreshold)),
      maxCandidates: clampInt(num(p.maxCandidates, DEFAULT_SUBJECT_POLICY.maxCandidates), 1, 8),
      confidenceRule: oneOf(CONFIDENCE_RULES, p.confidenceRule, DEFAULT_SUBJECT_POLICY.confidenceRule),
      abstainThreshold: clamp01(num(p.abstainThreshold, DEFAULT_SUBJECT_POLICY.abstainThreshold)),
    },
    global: {
      normalizeFinalAnswer: bool(p.normalizeFinalAnswer, DEFAULT_GLOBAL_POLICY.normalizeFinalAnswer),
      requireAnswerOnly: bool(p.requireAnswerOnly, DEFAULT_GLOBAL_POLICY.requireAnswerOnly),
      allowToolUse: bool(p.__allowToolUse, DEFAULT_GLOBAL_POLICY.allowToolUse),
      maxCostPerQuestionUsd: Math.max(0, num(p.maxCostPerQuestionUsd, DEFAULT_GLOBAL_POLICY.maxCostPerQuestionUsd)),
      maxLatencyMs: Math.max(0, num(p.__maxLatencyMs, DEFAULT_GLOBAL_POLICY.maxLatencyMs)),
    },
  };
}

export const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
export const clampInt = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(x)));

const SUBJECT_SET = new Set<string>(SUBJECTS);

/** `__subjectOverrides` is opaque JSON carried verbatim through the flat `Policy` (see `genomeToPolicy`) —
 *  unlike every other lever above, it was never validated against this genome's own schema before being
 *  merged live by `policyFor()`. A mutated/replayed/hand-edited flat Policy could smuggle an out-of-enum
 *  `solverStyle`, a non-finite `escalationThreshold`, or an unrecognized subject key straight into the
 *  resolved per-subject policy, bypassing every `oneOf`/`clamp01`/`clampInt` guard `defaults` already gets.
 *  Validate each field with the SAME guard `defaults` uses; a missing or invalid field is simply omitted
 *  (not substituted) so `policyFor()`'s existing `{...defaults, ...override}` spread falls back to the
 *  already-validated default for that one field, exactly as an invalid top-level flat lever already does. */
function sanitizeSubjectOverride(raw: unknown): Partial<SubjectPolicy> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const v = raw as Record<string, unknown>;
  const out: Partial<SubjectPolicy> = {};
  if (typeof v.solverStyle === 'string' && (SOLVER_STYLES as readonly string[]).includes(v.solverStyle)) {
    out.solverStyle = v.solverStyle as SolverStyle;
  }
  if (typeof v.answerFormat === 'string' && (ANSWER_FORMATS as readonly string[]).includes(v.answerFormat)) {
    out.answerFormat = v.answerFormat as AnswerFormat;
  }
  if (typeof v.verificationMode === 'string' && (VERIFICATION_MODES as readonly string[]).includes(v.verificationMode)) {
    out.verificationMode = v.verificationMode as VerificationMode;
  }
  if (typeof v.escalationThreshold === 'number' && Number.isFinite(v.escalationThreshold)) {
    out.escalationThreshold = clamp01(v.escalationThreshold);
  }
  if (typeof v.maxCandidates === 'number' && Number.isFinite(v.maxCandidates)) {
    out.maxCandidates = clampInt(v.maxCandidates, 1, 8);
  }
  if (typeof v.confidenceRule === 'string' && (CONFIDENCE_RULES as readonly string[]).includes(v.confidenceRule)) {
    out.confidenceRule = v.confidenceRule as ConfidenceRule;
  }
  if (typeof v.abstainThreshold === 'number' && Number.isFinite(v.abstainThreshold)) {
    out.abstainThreshold = clamp01(v.abstainThreshold);
  }
  return out;
}

function sanitizeSubjectOverrides(raw: unknown): Partial<Record<Subject, SubjectPolicy>> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Partial<Record<Subject, SubjectPolicy>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!SUBJECT_SET.has(key)) continue; // unrecognized subject: drop, never smuggle through
    const sanitized = sanitizeSubjectOverride(value);
    if (Object.keys(sanitized).length > 0) out[key as Subject] = sanitized as SubjectPolicy;
  }
  return out;
}
