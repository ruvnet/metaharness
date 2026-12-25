// router-calibration-loop-anchored — shared library (deterministic, $0, no network).
//
// FOLLOW-UP TO experiments/router-calibration-loop, pre-authorized by ADR-250
// ("Consequences": "The router-calibration-loop refutation feeds a design
// consequence forward: closing the credit→router loop needs outcome-anchored
// labels with credit as per-turn modulation, not raw `toQualityLabels`
// output. That follow-up is a new rung-2 experiment before any rung-3 attempt
// on routing economics.") This IS that experiment.
//
// QUESTION UNDER TEST: router-calibration-loop found raw `toQualityLabels`
// output is within-trajectory RELATIVE (fixed bound centered at multiplier=1,
// i.e. quality=0.5, regardless of the trajectory's own success/failure) and so
// carries ~zero outcome-level information once fed to `RouterExample.quality`
// (an ABSOLUTE scale). Does re-anchoring the label to the trajectory's
// realized outcome — then applying the existing per-turn relative credit
// signal as a bounded MODULATION around that anchor, instead of discarding
// the outcome and re-normalizing the modulation alone to [0,1] — produce a
// label that beats naive on BOTH calibration (ECE) and economics (cost <=
// naive at quality >= naive), closing the gap raw credit labels left open?
//
// anchored quality_k = clip(anchor + modulation_k, 0, 1), where
//   anchor       = 0.5 + anchorStrength * (2*outcome - 1)   (0.5±anchorStrength)
//   modulation_k = (creditQuality_k - 0.5) * (1 - anchorStrength)
// creditQuality_k is the existing toQualityLabels() output (identical
// mechanism, identical bound, untouched). anchorStrength is the one new,
// Darwin-bounded hyperparameter (darwin.mjs searches it in [0.05, 0.45]).
//
// Reuses router-calibration-loop's simulator VERBATIM (same CONFIG, same
// drawTask/genEpisode, same rng draw order) via import — never duplicated —
// so naive/credit/anchored are directly comparable: identical task and
// episode draws, common random numbers, only the label construction differs.
// v1's own files are NOT modified (its pinned byte-determinism history is
// untouched).
//
// HONEST BOUND: synthetic mechanism testbed, same construction as v1 (see its
// README). A result here is evidence about the LABEL-RECONSTRUCTION
// mechanism feeding the router's k-NN predictor — NOT a benchmark claim about
// production routing, and NOT the ADR-248 §6 LIVE acceptance gate. All
// randomness is mulberry32-seeded; all reported numbers are round6'd; no
// Date.now()/Math.random() anywhere.

import { processTrajectory, toQualityLabels, PAPER_DEFAULTS, round6 } from '../../packages/turn-credit/dist/index.js';
import { Router, calibrationReport } from '../../packages/router/dist/index.js';
import { CONFIG, drawTask, genEpisode } from '../router-calibration-loop/lib.mjs';

export { CONFIG };

/** Frozen default — overridden only by darwin.mjs's bounded search over this one lever. */
export const DEFAULT_ANCHOR_STRENGTH = 0.3;
export const ANCHOR_BOUNDS = Object.freeze({ min: 0.05, max: 0.45 });

const clip = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
const sd = (xs) => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
};

/**
 * Label one episode under all three arms (naive, credit, anchored).
 * Identical turn embeddings; only the quality label differs.
 */
export function labelEpisode(episode, anchorStrength = DEFAULT_ANCHOR_STRENGTH, cfg = CONFIG) {
  const credit = processTrajectory({
    evidence: episode.turns.map((t) => ({ turn: t.turn, evidence: t.evidence, label: t.label })),
    mode: 'verifier-delta-proxy',
    prior: cfg.prior,
    success: episode.outcome === 1,
    config: PAPER_DEFAULTS,
  });
  const qualityByTurn = new Map(toQualityLabels(credit).map((q) => [q.turn, q.quality]));
  const anchor = 0.5 + anchorStrength * (2 * episode.outcome - 1);
  const naive = [];
  const creditArm = [];
  const anchored = [];
  for (const t of episode.turns) {
    const creditQ = qualityByTurn.get(t.turn);
    const modulation = (creditQ - 0.5) * (1 - anchorStrength);
    naive.push({ embedding: t.embedding, quality: episode.outcome });
    creditArm.push({ embedding: t.embedding, quality: creditQ });
    anchored.push({ embedding: t.embedding, quality: round6(clip(anchor + modulation, 0, 1)) });
  }
  return { naive, credit: creditArm, anchored, credits: credit };
}

/** Run the full 3-arm loop for one seed at a given anchorStrength. */
export function runSeed(seed, anchorStrength = DEFAULT_ANCHOR_STRENGTH, cfg = CONFIG) {
  return runSeedImpl(seed, anchorStrength, cfg);
}

function runSeedImpl(seed, anchorStrength, cfg) {
  const mk = mulberry32Local(seed);
  const examples = { naive: { cheap: [], frontier: [] }, credit: { cheap: [], frontier: [] }, anchored: { cheap: [], frontier: [] } };
  const diag = { anchoredSuccessQ: [], anchoredFailQ: [] };
  for (let i = 0; i < cfg.trainTasks; i++) {
    const task = drawTask(mk, cfg);
    for (const modelId of ['cheap', 'frontier']) {
      const ep = genEpisode(mk, task, modelId, cfg);
      const { naive, credit, anchored } = labelEpisode(ep, anchorStrength, cfg);
      examples.naive[modelId].push(...naive);
      examples.credit[modelId].push(...credit);
      examples.anchored[modelId].push(...anchored);
      for (const ex of anchored) (ep.outcome === 1 ? diag.anchoredSuccessQ : diag.anchoredFailQ).push(ex.quality);
    }
  }

  const routers = {};
  const candidateRefs = {};
  for (const arm of ['naive', 'credit', 'anchored']) {
    const candidates = ['cheap', 'frontier'].map((id) => ({
      id,
      costPerMTok: cfg.models[id].costPerMTok,
      examples: examples[arm][id],
    }));
    routers[arm] = new Router({ candidates, k: cfg.k, qualityBar: cfg.qualityBar });
    candidateRefs[arm] = Object.fromEntries(candidates.map((c) => [c.id, c]));
  }

  const evalTasks = [];
  for (let i = 0; i < cfg.evalTasks; i++) {
    const task = drawTask(mk, cfg);
    const outcomes = { cheap: mk() < task.p.cheap ? 1 : 0, frontier: mk() < task.p.frontier ? 1 : 0 };
    const tokens = Math.round(cfg.tokensRange[0] + (cfg.tokensRange[1] - cfg.tokensRange[0]) * mk());
    evalTasks.push({ task, outcomes, tokens });
  }

  const calPairs = { naive: [], credit: [], anchored: [] };
  for (const { task, outcomes } of evalTasks) {
    for (const arm of ['naive', 'credit', 'anchored']) {
      for (const modelId of ['cheap', 'frontier']) {
        const predicted = clip(routers[arm].predict(candidateRefs[arm][modelId], task.embedding), 0, 1);
        calPairs[arm].push({ predicted, realized: outcomes[modelId] });
      }
    }
  }
  const calibration = {
    naive: calibrationReport(calPairs.naive),
    credit: calibrationReport(calPairs.credit),
    anchored: calibrationReport(calPairs.anchored),
  };

  const econ = {};
  for (const arm of ['naive', 'credit', 'anchored']) {
    let cost = 0;
    const quality = [];
    let metBar = 0;
    for (const { task, outcomes, tokens } of evalTasks) {
      const r = routers[arm].route(task.embedding);
      cost += (r.costPerMTok * tokens) / 1e6;
      quality.push(outcomes[r.id]);
      if (r.metBar) metBar++;
    }
    econ[arm] = {
      cost: round6(cost),
      realizedQuality: round6(mean(quality)),
      metBarShare: round6(metBar / evalTasks.length),
    };
  }

  const claims = {
    calibration: calibration.anchored.ece < calibration.naive.ece,
    economics: econ.anchored.cost <= econ.naive.cost && econ.anchored.realizedQuality >= econ.naive.realizedQuality,
    beatsRawCredit: calibration.anchored.ece <= calibration.credit.ece && econ.anchored.realizedQuality >= econ.credit.realizedQuality,
  };

  return {
    seed,
    anchorStrength,
    calibration: {
      naive: { ece: calibration.naive.ece, brier: calibration.naive.brier },
      credit: { ece: calibration.credit.ece, brier: calibration.credit.brier },
      anchored: { ece: calibration.anchored.ece, brier: calibration.anchored.brier },
    },
    econ,
    claims,
    diagnostics: {
      anchoredLabelMeanSuccessTraj: round6(mean(diag.anchoredSuccessQ)),
      anchoredLabelMeanFailTraj: round6(mean(diag.anchoredFailQ)),
    },
  };
}

// local mulberry32 (identical algorithm to v1's; kept local so this file has
// no hidden coupling to v1's export beyond CONFIG/drawTask/genEpisode, which
// ARE shared deliberately for common-random-number comparability).
function mulberry32Local(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Run all seeds + means + overall claim verdicts, at a given anchorStrength. */
export function runExperiment(anchorStrength = DEFAULT_ANCHOR_STRENGTH, cfg = CONFIG) {
  const perSeed = cfg.seeds.map((s) => runSeedImpl(s, anchorStrength, cfg));
  const m = (pick) => round6(mean(perSeed.map(pick)));
  const meanRow = {
    calibration: {
      naive: { ece: m((r) => r.calibration.naive.ece), brier: m((r) => r.calibration.naive.brier) },
      credit: { ece: m((r) => r.calibration.credit.ece), brier: m((r) => r.calibration.credit.brier) },
      anchored: { ece: m((r) => r.calibration.anchored.ece), brier: m((r) => r.calibration.anchored.brier) },
    },
    econ: {
      naive: { cost: m((r) => r.econ.naive.cost), realizedQuality: m((r) => r.econ.naive.realizedQuality) },
      credit: { cost: m((r) => r.econ.credit.cost), realizedQuality: m((r) => r.econ.credit.realizedQuality) },
      anchored: { cost: m((r) => r.econ.anchored.cost), realizedQuality: m((r) => r.econ.anchored.realizedQuality) },
    },
  };
  const verdicts = {
    calibration: {
      perSeed: perSeed.map((r) => r.claims.calibration),
      onMeans: meanRow.calibration.anchored.ece < meanRow.calibration.naive.ece,
    },
    economics: {
      perSeed: perSeed.map((r) => r.claims.economics),
      onMeans:
        meanRow.econ.anchored.cost <= meanRow.econ.naive.cost &&
        meanRow.econ.anchored.realizedQuality >= meanRow.econ.naive.realizedQuality,
    },
    beatsRawCredit: {
      perSeed: perSeed.map((r) => r.claims.beatsRawCredit),
      onMeans:
        meanRow.calibration.anchored.ece <= meanRow.calibration.credit.ece &&
        meanRow.econ.anchored.realizedQuality >= meanRow.econ.credit.realizedQuality,
    },
  };
  return { data_source: 'SYNTHETIC', anchorStrength, perSeed, mean: meanRow, verdicts };
}
