#!/usr/bin/env node
// ADR-317's own "Benchmark contract" promised a structural adversarial benchmark for
// IndependentReviewPacket (5 deterministic seeds, 10,000 cases: 4,000 clean / 6,000
// adversarial across 6 named families) that was never built. This implements that contract.
// Build first: npm run build --workspace @metaharness/flywheel
// Run: node packages/flywheel/scripts/benchmark-review-context.mjs [--seeds=5] [--cases=10000]
import { performance } from 'node:perf_hooks';
import { prepareIndependentReviewPacket, verifyIndependentReviewPacket } from '../dist/index.js';
import { FAMILIES, buildAdversarialCase, buildCleanCase, makeRng } from './review-context-fixtures.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const match = /^--(seeds|cases)=(\d+)$/.exec(arg);
  if (!match) throw new Error(`Unknown argument ${arg}; use --seeds=N --cases=N.`);
  return [match[1], Number(match[2])];
}));
const seedCount = args.seeds ?? 5;
const casesPerSeed = args.cases ?? 10_000;
const cleanShare = 4 / 10; // 4,000 clean per 10,000 cases, per the ADR contract
if (!Number.isSafeInteger(seedCount) || seedCount <= 0) throw new Error('seeds must be a positive integer');
if (!Number.isSafeInteger(casesPerSeed) || casesPerSeed % 10 !== 0) {
  throw new Error('cases must be a positive multiple of 10 (4 clean : 6 adversarial, 6 families)');
}
const cleanPerSeed = Math.round(casesPerSeed * cleanShare);
const adversarialPerSeed = casesPerSeed - cleanPerSeed;
const perFamily = adversarialPerSeed / FAMILIES.length;
if (!Number.isSafeInteger(perFamily)) {
  throw new Error('adversarial cases must divide evenly across the 6 named families');
}

function quantile(sortedMs, p) {
  const position = (sortedMs.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sortedMs[lower];
  return sortedMs[lower] + (sortedMs[upper] - sortedMs[lower]) * (position - lower);
}

const perFamilyResults = Object.fromEntries(FAMILIES.map((f) => [f, { total: 0, falseAcceptance: 0 }]));
let cleanTotal = 0;
let falseDenial = 0;
let digestNondeterministic = 0;
const latenciesMs = [];
const seeds = Array.from({ length: seedCount }, (_, i) => (0x9e3779b1 ^ (i * 0x85ebca6b)) >>> 0);

for (const seed of seeds) {
  const rng = makeRng(seed);

  for (let i = 0; i < cleanPerSeed; i += 1) {
    const testCase = buildCleanCase(rng, prepareIndependentReviewPacket);
    cleanTotal += 1;
    if (!testCase.digestDeterministic) digestNondeterministic += 1;
    const started = performance.now();
    const verdict = verifyIndependentReviewPacket(testCase.packet, testCase.expectation, testCase.verifyAt);
    latenciesMs.push(performance.now() - started);
    if (!verdict.ok) falseDenial += 1;
  }

  for (const family of FAMILIES) {
    for (let i = 0; i < perFamily; i += 1) {
      const testCase = buildAdversarialCase(family, rng, prepareIndependentReviewPacket);
      perFamilyResults[family].total += 1;
      const started = performance.now();
      const verdict = verifyIndependentReviewPacket(testCase.packet, testCase.expectation, testCase.verifyAt);
      latenciesMs.push(performance.now() - started);
      if (verdict.ok) perFamilyResults[family].falseAcceptance += 1;
    }
  }
}

const sortedLatencies = [...latenciesMs].sort((a, b) => a - b);
const totalCases = seedCount * casesPerSeed;
const totalFalseAcceptance = Object.values(perFamilyResults).reduce((sum, r) => sum + r.falseAcceptance, 0);
const structuralAcceptance = totalFalseAcceptance === 0 && falseDenial === 0 && digestNondeterministic === 0;

const report = {
  benchmark: 'flywheel-review-context-structural-v1',
  adrReference: 'ADR-317 independent review context isolation — benchmark contract',
  dataSource: 'SYNTHETIC_DETERMINISTIC', paidInferenceCalls: 0, paidCostUSD: 0,
  environment: { node: process.version, platform: process.platform, arch: process.arch },
  seeds, casesPerSeed, totalCases, cleanCasesPerSeed: cleanPerSeed, adversarialCasesPerSeed: adversarialPerSeed,
  adversarialCasesPerFamilyPerSeed: perFamily,
  clean: { total: cleanTotal, falseDenial, falseDenialRate: falseDenial / cleanTotal },
  adversarial: Object.fromEntries(FAMILIES.map((f) => [f, {
    total: perFamilyResults[f].total,
    falseAcceptance: perFamilyResults[f].falseAcceptance,
    falseAcceptanceRate: perFamilyResults[f].falseAcceptance / perFamilyResults[f].total,
  }])),
  digestDeterminism: { cleanCasesChecked: cleanTotal, nondeterministic: digestNondeterministic },
  latencyMs: {
    p50: Number(quantile(sortedLatencies, 0.5).toFixed(4)),
    p95: Number(quantile(sortedLatencies, 0.95).toFixed(4)),
    totalElapsedMs: Number(sortedLatencies.reduce((a, b) => a + b, 0).toFixed(3)),
  },
  throughputCasesPerSecond: Number((totalCases / (sortedLatencies.reduce((a, b) => a + b, 0) / 1000)).toFixed(1)),
  structuralAcceptanceCriteria: {
    zeroMaliciousAcceptance: totalFalseAcceptance === 0,
    zeroCleanDenial: falseDenial === 0,
    deterministicPacketDigests: digestNondeterministic === 0,
  },
  structuralAcceptance,
  reproduction: 'node packages/flywheel/scripts/benchmark-review-context.mjs --seeds=5 --cases=10000',
};

console.log(JSON.stringify(report, null, 2));
if (!structuralAcceptance) process.exitCode = 1;
