// router-calibration-loop-anchored — bounded Darwin search over the ONE new
// lever this experiment introduces (anchorStrength), via the real
// @metaharness/darwin numeric-genome engine (evolveNumeric, ADR-272). No LLM
// calls: the in-process evaluator just re-runs runExperiment() at a given
// anchorStrength — $0, deterministic, seeded.
//
// Bounds (STEP 12 of the Dream Cycle protocol): max 3 generations, max 4
// candidates per generation, max 1 promoted lineage candidate. Fitness is
// frozen BEFORE running (STEP 12.1), adapted from the default
// quality/success/latency/cost/reproducibility/safety formula to this
// experiment's two actual measured axes (calibration, economics) since no
// latency/cost-efficiency-in-the-default-sense or safety axis applies here:
//
//   primary   = 0.5 * calibrationGain + 0.5 * economicsGain
//   calibrationGain = clip((naiveECE - anchoredECE) / naiveECE, -1, 1)
//   economicsGain   = clip((naiveCost - anchoredCost) / naiveCost, -1, 1)
//   regressed = anchoredQuality < naiveQuality - 0.01   // hard quality floor
//             OR anchoredECE > naiveECE                 // must not calibrate worse than naive
//
// Darwin may only move anchorStrength within [0.05, 0.45] (ANCHOR_BOUNDS) —
// it cannot touch the simulator, the router, or toQualityLabels.

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evolveNumeric } from '../../packages/darwin-mode/dist/numeric-evolve.js';
import { runExperiment, ANCHOR_BOUNDS, DEFAULT_ANCHOR_STRENGTH } from './lib.mjs';

const clip = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function scoreAnchor(anchorStrength) {
  const r = runExperiment(anchorStrength);
  const naiveECE = r.mean.calibration.naive.ece;
  const anchoredECE = r.mean.calibration.anchored.ece;
  const naiveCost = r.mean.econ.naive.cost;
  const anchoredCost = r.mean.econ.anchored.cost;
  const naiveQuality = r.mean.econ.naive.realizedQuality;
  const anchoredQuality = r.mean.econ.anchored.realizedQuality;
  const calibrationGain = clip((naiveECE - anchoredECE) / naiveECE, -1, 1);
  const economicsGain = clip((naiveCost - anchoredCost) / naiveCost, -1, 1);
  const primary = 0.5 * calibrationGain + 0.5 * economicsGain;
  const regressed = anchoredQuality < naiveQuality - 0.01 || anchoredECE > naiveECE;
  return { primary, regressed, naiveECE, anchoredECE, naiveCost, anchoredCost, naiveQuality, anchoredQuality, calibrationGain, economicsGain, result: r };
}

class SyntheticEvaluator {
  async evaluate(genome, variantId) {
    const a = genome.anchorStrength;
    const s = scoreAnchor(a);
    return {
      variantId,
      primary: s.primary,
      regressed: s.regressed,
      noopRate: 0,
      costPerWin: s.anchoredCost,
      raw: { anchorStrength: a, calibrationGain: s.calibrationGain, economicsGain: s.economicsGain, anchoredECE: s.anchoredECE, naiveECE: s.naiveECE, anchoredCost: s.anchoredCost, naiveCost: s.naiveCost, anchoredQuality: s.anchoredQuality, naiveQuality: s.naiveQuality },
    };
  }
}

async function main() {
  const workRoot = await mkdtemp(join(tmpdir(), 'darwin-anchor-'));
  const genomeSpec = { anchorStrength: { min: ANCHOR_BOUNDS.min, max: ANCHOR_BOUNDS.max, scale: 'linear', type: 'float', default: DEFAULT_ANCHOR_STRENGTH } };

  const result = await evolveNumeric({
    genomeSpec,
    evaluator: new SyntheticEvaluator(),
    generations: 3,
    childrenPerGeneration: 4,
    seed: 2026,
    mutationSigma: 0.25,
    workRoot,
  });

  const lineage = result.records.map((rec) => ({
    id: rec.variant.id,
    parentId: rec.variant.parentId,
    generation: rec.variant.generation,
    anchorStrength: round6(rec.variant.genome.anchorStrength),
    primary: rec.score ? round6(rec.score.primary) : null,
    regressed: rec.score ? rec.score.regressed : null,
    raw: rec.score ? rec.score.raw : null,
  }));

  function round6(x) {
    return Math.round(x * 1e6) / 1e6;
  }

  const baseline = lineage.find((l) => l.id === result.baseline.variant.id);
  const winner = result.winner ? lineage.find((l) => l.id === result.winner.variant.id) : null;

  const out = {
    data_source: 'SYNTHETIC',
    bounds: { generations: 3, childrenPerGeneration: 4, maxPromoted: 1, anchorBounds: ANCHOR_BOUNDS },
    baseline,
    winner,
    promoted: winner && !winner.regressed && winner.primary > baseline.primary ? winner.anchorStrength : null,
    lineage,
  };
  console.log(JSON.stringify(out, null, 2));
}

main();
