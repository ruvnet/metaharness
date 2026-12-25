// router-calibration-loop-anchored — runner. Compact per-seed + mean tables
// for all three labeling arms (naive 0/1, raw credit toQualityLabels,
// outcome-anchored+modulated) at the frozen default anchorStrength, plus
// per-claim verdicts. `--check` re-runs everything and exits non-zero if any
// byte differs (determinism gate). `--anchor <0..1>` overrides anchorStrength
// (used by darwin.mjs's bounded search; the committed numbers below are at
// DEFAULT_ANCHOR_STRENGTH unless stated otherwise).
//
// HONEST BOUND: synthetic mechanism testbed (see lib.mjs header + README.md).
// data_source: SYNTHETIC. Not the ADR-248 §6 LIVE acceptance gate.

import { CONFIG, DEFAULT_ANCHOR_STRENGTH, runExperiment } from './lib.mjs';

const argAnchor = process.argv.find((a) => a.startsWith('--anchor='));
const anchorStrength = argAnchor ? Number(argAnchor.split('=')[1]) : DEFAULT_ANCHOR_STRENGTH;

const result = runExperiment(anchorStrength);

const f = (x) => x.toFixed(6);
console.log('router-calibration-loop-anchored — outcome-anchored labels vs naive/raw-credit [SYNTHETIC]');
console.log(
  `seeds=[${CONFIG.seeds.join(',')}] trainTasks=${CONFIG.trainTasks} evalTasks=${CONFIG.evalTasks} ` +
    `turns=${CONFIG.turns} k=${CONFIG.k} qualityBar=${CONFIG.qualityBar} anchorStrength=${anchorStrength}`
);

console.log('\n== calibration (held-out predictedQuality vs realized 0/1; lower is better) ==');
console.log(`${'seed'.padEnd(6)} ${'arm'.padEnd(9)} ${'ECE'.padStart(10)} ${'Brier'.padStart(10)}`);
for (const r of result.perSeed) {
  for (const arm of ['naive', 'credit', 'anchored']) {
    console.log(`${(arm === 'naive' ? String(r.seed) : '').padEnd(6)} ${arm.padEnd(9)} ${f(r.calibration[arm].ece).padStart(10)} ${f(r.calibration[arm].brier).padStart(10)}`);
  }
}
for (const arm of ['naive', 'credit', 'anchored']) {
  console.log(`${(arm === 'naive' ? 'mean' : '').padEnd(6)} ${arm.padEnd(9)} ${f(result.mean.calibration[arm].ece).padStart(10)} ${f(result.mean.calibration[arm].brier).padStart(10)}`);
}

console.log(`\n== economics (route ${CONFIG.evalTasks} held-out tasks at qualityBar=${CONFIG.qualityBar}; common random numbers) ==`);
console.log(`${'seed'.padEnd(6)} ${'arm'.padEnd(9)} ${'cost($)'.padStart(10)} ${'quality'.padStart(9)}`);
const econRow = (tag, arm, e) => `${String(tag).padEnd(6)} ${arm.padEnd(9)} ${f(e.cost).padStart(10)} ${f(e.realizedQuality).padStart(9)}`;
for (const r of result.perSeed) {
  console.log(econRow(r.seed, 'naive', r.econ.naive));
  console.log(econRow('', 'credit', r.econ.credit));
  console.log(econRow('', 'anchored', r.econ.anchored));
}
console.log(econRow('mean', 'naive', result.mean.econ.naive));
console.log(econRow('', 'credit', result.mean.econ.credit));
console.log(econRow('', 'anchored', result.mean.econ.anchored));

console.log('\n== diagnostics: does the anchored label keep the outcome level? ==');
for (const r of result.perSeed) {
  console.log(`seed ${String(r.seed).padEnd(4)} anchoredLabel mean successTraj=${f(r.diagnostics.anchoredLabelMeanSuccessTraj)} failTraj=${f(r.diagnostics.anchoredLabelMeanFailTraj)}`);
}

console.log('\n== claims ==');
const verdict = (v) => (v ? 'SUPPORTED' : 'REFUTED');
const seedMarks = (xs) => xs.map((x) => (x ? 'pass' : 'fail')).join(',');
console.log(`claim 1 (anchored ECE < naive ECE):                          ${verdict(result.verdicts.calibration.onMeans)}  [per-seed: ${seedMarks(result.verdicts.calibration.perSeed)}]`);
console.log(`claim 2 (anchored cost <= naive at equal-or-better quality): ${verdict(result.verdicts.economics.onMeans)}  [per-seed: ${seedMarks(result.verdicts.economics.perSeed)}]`);
console.log(`claim 3 (anchored beats raw credit on both axes):            ${verdict(result.verdicts.beatsRawCredit.onMeans)}  [per-seed: ${seedMarks(result.verdicts.beatsRawCredit.perSeed)}]`);
console.log('\ndata_source: SYNTHETIC — mechanism evidence only; see README "Honest bounds".');

if (process.argv.includes('--check')) {
  const a = JSON.stringify(result);
  const b = JSON.stringify(runExperiment(anchorStrength));
  if (a !== b) {
    console.error('DETERMINISM CHECK FAILED: two runs of the same seeds/anchor differ.');
    process.exit(1);
  }
  console.log('determinism check: PASS (two full runs byte-identical)');
}
