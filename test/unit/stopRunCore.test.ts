import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeStopRuns,
  describeStopRun,
  evaluateBarStopRuns,
} from '../../public/stop-run-core.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../../public/settings-core.js';

function cell(price: number, bidVolume = 0, askVolume = 0, neutralVolume = 0) {
  return { price, bidVolume, askVolume, neutralVolume, trades: 1 };
}

function makeBar(seq: number, high: number, low: number, close: number, cells: any[] = []) {
  return { seq, high, low, close, open: close, cells };
}

test('stop-run estimates count only aggressive flow strictly beyond the prior high/low', () => {
  const prior = [
    makeBar(1, 7001, 6999, 7000),
    makeBar(2, 7001.25, 6999.25, 7000.5),
  ];
  const current = makeBar(3, 7002, 6998, 7000.25, [
    cell(7001.25, 0, 100, 0), // at trigger, not beyond
    cell(7001.5, 5, 10, 0),
    cell(7002, 7, 25, 0),
    cell(7000, 1000, 1000, 0),
    cell(6999, 100, 0, 0), // at trigger, not beyond
    cell(6998.75, 12, 3, 0),
    cell(6998, 18, 2, 0),
    cell(6998.5, 0, 0, 99),
  ]);
  const estimate = evaluateBarStopRuns(current, prior, { minContracts: 10 });
  assert.ok(estimate);
  assert.equal(estimate.upper.contracts, 35);
  assert.equal(estimate.upper.triggerPrice, 7001.25);
  assert.equal(estimate.upper.extremePrice, 7002);
  assert.equal(estimate.upper.rejected, true);
  assert.equal(estimate.upper.mboExhausted, false);
  assert.equal(estimate.upper.lookbackBars, 2);
  assert.equal(estimate.lower.contracts, 30);
  assert.equal(estimate.lower.triggerPrice, 6999);
  assert.equal(estimate.lower.extremePrice, 6998);
  assert.equal(estimate.lower.rejected, true);

  // Threshold applies independently per side.
  const upperOnly = evaluateBarStopRuns(current, prior, { minContracts: 31 });
  assert.ok(upperOnly);
  assert.equal(upperOnly.upper.contracts, 35);
  assert.equal(upperOnly.lower, undefined);
  assert.equal(evaluateBarStopRuns(current, prior, { minContracts: 36 }), null);

  // No prior bars -> no estimate.
  assert.equal(evaluateBarStopRuns(current, [], { minContracts: 1 }), null);
});

test('stop-run estimates distinguish breakout vs rejected sweeps and MBO confirmation', () => {
  const prior = [makeBar(1, 7005, 6995, 7000)];
  const breakout = makeBar(2, 7006, 7000, 7006, [cell(7005.5, 0, 12)]);
  const unfiltered = evaluateBarStopRuns(breakout, prior, { minContracts: 10 });
  assert.ok(unfiltered);
  assert.equal(unfiltered.upper.rejected, false);
  // rejectedOnly filters out a breakout without MBO confirmation.
  assert.equal(evaluateBarStopRuns(breakout, prior, { minContracts: 10, rejectedOnly: true }), null);
  const confirmed = evaluateBarStopRuns(breakout, prior, {
    minContracts: 10,
    rejectedOnly: true,
    upperMboExhaustion: true,
  });
  assert.ok(confirmed);
  assert.equal(confirmed.upper.rejected, true);
  assert.equal(confirmed.upper.mboExhausted, true);

  // A close back inside the prior range marks a rejected sweep.
  const rejectedBar = makeBar(2, 7006, 7000, 7004, [cell(7005.5, 0, 12)]);
  const rejected = evaluateBarStopRuns(rejectedBar, prior, { minContracts: 10, rejectedOnly: true });
  assert.ok(rejected);
  assert.equal(rejected.upper.rejected, true);
  assert.equal(rejected.upper.mboExhausted, false);

  // Lower-side symmetry.
  const lowerBreakout = makeBar(2, 7000, 6994, 6994, [cell(6994.5, 14, 0)]);
  assert.equal(evaluateBarStopRuns(lowerBreakout, prior, { minContracts: 10, rejectedOnly: true }), null);
  const lowerConfirmed = evaluateBarStopRuns(lowerBreakout, prior, {
    minContracts: 10,
    rejectedOnly: true,
    lowerMboExhaustion: true,
  });
  assert.ok(lowerConfirmed);
  assert.equal(lowerConfirmed.lower.rejected, true);
  assert.equal(lowerConfirmed.lower.mboExhausted, true);
});

test('computeStopRuns shows upper stops only on a following down rotation and lower only on up rotation', () => {
  const prior = makeBar(1, 7005, 6995, 7000);
  const upSweep = { ...makeBar(2, 7006, 7000, 7006, [cell(7005.5, 0, 12)]), direction: 'up' };
  const downTarget = {
    ...makeBar(3, 7005, 7003, 7003),
    direction: 'down',
    open: 7005,
    close: 7003,
  };
  const upperMap = computeStopRuns([prior, upSweep, downTarget], {
    lookbackBars: 1,
    minContracts: 10,
  });
  assert.equal(upperMap.has(2), false);
  const upper = upperMap.get(3)?.upper;
  assert.ok(upper);
  assert.equal(upper.contracts, 12);
  assert.equal(upper.rotated, true);
  assert.equal(upper.sweepBarSeq, 2);
  assert.equal(upperMap.get(3)?.lower, undefined);

  // A continuation/up bar does not receive upper stop estimates.
  const upTarget = { ...makeBar(3, 7007, 7005, 7007), direction: 'up' };
  assert.equal(
    computeStopRuns([prior, upSweep, upTarget], { lookbackBars: 1, minContracts: 10 }).has(3),
    false,
  );
  // An unresolved final sweep bar is not shown until it rotates.
  assert.equal(computeStopRuns([prior, upSweep], { lookbackBars: 1, minContracts: 10 }).size, 0);

  const downSweep = {
    ...makeBar(2, 7000, 6994, 6994, [cell(6994.5, 14, 0)]),
    direction: 'down',
  };
  const upTarget2 = { ...makeBar(3, 6996, 6994, 6996), direction: 'up' };
  const lowerMap = computeStopRuns([prior, downSweep, upTarget2], {
    lookbackBars: 1,
    minContracts: 10,
  });
  const lower = lowerMap.get(3)?.lower;
  assert.ok(lower);
  assert.equal(lower.contracts, 14);
  assert.equal(lower.rotated, true);
  assert.equal(lower.sweepBarSeq, 2);
  const downTarget2 = { ...makeBar(3, 6995, 6992, 6992), direction: 'down' };
  assert.equal(
    computeStopRuns([prior, downSweep, downTarget2], { lookbackBars: 1, minContracts: 10 }).has(3),
    false,
  );
});

test('computeStopRuns respects lookback windows and MBO exhaustion callback on the sweep bar', () => {
  const bar1 = { ...makeBar(1, 7010, 6990, 7000), direction: 'up' };
  const bar2 = { ...makeBar(2, 7005, 6995, 7000), direction: 'down' };
  const bar3 = {
    ...makeBar(3, 7006, 6994, 7004, [
      cell(7005.5, 0, 12),
      cell(6994.5, 11, 0),
    ]),
    direction: 'up',
  };
  const bar4Down = { ...makeBar(4, 7005, 7002, 7002), direction: 'down' };
  const withLookback1 = computeStopRuns([bar1, bar2, bar3, bar4Down], {
    lookbackBars: 1,
    minContracts: 10,
  });
  const estimate = withLookback1.get(4);
  assert.ok(estimate);
  assert.equal(estimate.upper.contracts, 12);
  assert.equal(estimate.upper.triggerPrice, 7005);
  assert.equal(estimate.upper.lookbackBars, 1);
  assert.equal(estimate.upper.rotated, true);
  assert.equal(estimate.upper.sweepBarSeq, 3);
  assert.equal(estimate.lower, undefined);
  assert.equal(withLookback1.has(3), false);
  assert.equal(withLookback1.has(1), false);

  // With two prior bars, 7010/6990 block both sweeps.
  const withLookback2 = computeStopRuns([bar1, bar2, bar3, bar4Down], {
    lookbackBars: 2,
    minContracts: 10,
  });
  assert.equal(withLookback2.has(4), false);

  // MBO callback runs on the sweep bar (not the rotation target) and can
  // promote a non-rejected sweep for rejectedOnly mode.
  const sweepPrior = { ...makeBar(1, 7005, 6995, 7000), direction: 'up' };
  const breakoutSweep = {
    ...makeBar(2, 7006, 7000, 7006, [cell(7005.5, 0, 12)]),
    direction: 'up',
  };
  const targetDown = { ...makeBar(3, 7005, 7003, 7003), direction: 'down' };
  const filteredOut = computeStopRuns([sweepPrior, breakoutSweep, targetDown], {
    lookbackBars: 1,
    minContracts: 10,
    rejectedOnly: true,
  });
  assert.equal(filteredOut.has(3), false);
  const seenSeqs: number[] = [];
  const confirmed = computeStopRuns([sweepPrior, breakoutSweep, targetDown], {
    lookbackBars: 1,
    minContracts: 10,
    rejectedOnly: true,
    getMboExhaustion: (bar: any) => {
      seenSeqs.push(bar.seq);
      return { buyerExhaustion: true };
    },
  });
  const upper = confirmed.get(3)?.upper;
  assert.ok(upper);
  assert.equal(upper.rejected, true);
  assert.equal(upper.mboExhausted, true);
  assert.equal(upper.rotated, true);
  assert.equal(seenSeqs.includes(2), true);
  assert.equal(seenSeqs.includes(3), false);
});

test('describeStopRun formats estimates and caveat for tooltips', () => {
  const text = describeStopRun(
    {
      upper: {
        side: 'upper',
        triggerPrice: 7001.25,
        extremePrice: 7002,
        contracts: 35,
        rejected: true,
        mboExhausted: true,
      },
      lower: {
        side: 'lower',
        triggerPrice: 6999,
        extremePrice: 6998,
        contracts: 30,
        rejected: false,
        mboExhausted: false,
      },
    },
    {
      formatPrice: (value: number) => value.toFixed(2),
      formatContracts: (value: number) => `${value}`,
    },
  );
  assert.match(text, /Estimated short stops \(buy stops above\): ~35 contracts/);
  assert.match(text, /trigger 7001\.25 · extreme 7002\.00 · rejected sweep · MBO exhaustion confirmation/);
  assert.match(text, /Estimated long stops \(sell stops below\): ~30 contracts/);
  assert.match(text, /breakout sweep/);
  assert.match(text, /resting stops are not published/);
  assert.equal(describeStopRun(null), '');
  const rotated = describeStopRun(
    {
      upper: {
        side: 'upper',
        triggerPrice: 7001.25,
        extremePrice: 7002,
        contracts: 20,
        rejected: false,
        mboExhausted: false,
        rotated: true,
        sweepBarSeq: 7,
      },
    },
    {
      formatPrice: (value: number) => value.toFixed(2),
      formatContracts: (value: number) => `${value}`,
    },
  );
  assert.match(rotated, /rotated sweep · swept bar #7/);
});

test('stop-run settings normalize with safe defaults', () => {
  assert.equal(DEFAULT_SETTINGS.footprint.showStopRuns, true);
  assert.equal(DEFAULT_SETTINGS.footprint.stopRejectedOnly, false);
  assert.equal(DEFAULT_SETTINGS.footprint.stopMinContracts, 10);
  assert.equal(DEFAULT_SETTINGS.footprint.stopLookbackBars, 3);
  const normalized = normalizeSettings({
    footprint: {
      showStopRuns: false,
      stopRejectedOnly: true,
      stopMinContracts: 0,
      stopLookbackBars: 999,
    },
  });
  assert.equal(normalized.footprint.showStopRuns, false);
  assert.equal(normalized.footprint.stopRejectedOnly, true);
  assert.equal(normalized.footprint.stopMinContracts, DEFAULT_SETTINGS.footprint.stopMinContracts);
  assert.equal(normalized.footprint.stopLookbackBars, DEFAULT_SETTINGS.footprint.stopLookbackBars);
  const custom = normalizeSettings({
    footprint: { stopMinContracts: 50, stopLookbackBars: 5 },
  });
  assert.equal(custom.footprint.stopMinContracts, 50);
  assert.equal(custom.footprint.stopLookbackBars, 5);
});
