import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeStopRuns,
  describeStopRun,
  evaluateBarStopRuns,
  evaluatePivotStopRun,
} from '../../public/stop-run-core.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../../public/settings-core.js';

function cell(price: number, bidVolume = 0, askVolume = 0, neutralVolume = 0) {
  return { price, bidVolume, askVolume, neutralVolume, trades: 1 };
}

function makeBar(seq: number, high: number, low: number, close: number, cells: any[] = [], extra: any = {}) {
  return { seq, high, low, close, open: close, cells, ...extra };
}

test('raw stop-run diagnostics count aggressive flow strictly beyond the prior high/low', () => {
  const prior = [
    makeBar(1, 7001, 6999, 7000),
    makeBar(2, 7001.25, 6999.25, 7000.5),
  ];
  const current = makeBar(3, 7002, 6998, 7000.25, [
    cell(7001.25, 0, 100, 0), // at trigger, not beyond
    cell(7001.5, 5, 10, 0),
    cell(7002, 7, 25, 0),
    cell(6998.75, 12, 3, 0),
    cell(6998, 18, 2, 0),
  ]);
  const estimate = evaluateBarStopRuns(current, prior, { minContracts: 10 });
  assert.ok(estimate);
  assert.equal(estimate.upper.contracts, 35);
  assert.equal(estimate.lower.contracts, 30);
  assert.equal(evaluateBarStopRuns(current, [], { minContracts: 1 }), null);
});

test('pivot stop counts only aggressive volume within N ticks of the pivot extreme and beyond the prior high', () => {
  const prior = [makeBar(1, 7005, 6995, 7000)];
  const pivot = makeBar(
    2,
    7006,
    7000,
    7006,
    [
      cell(7002, 0, 50, 0), // old accumulation, far below the pivot band
      cell(7005, 0, 20, 0), // top band boundary but not strictly beyond prior high
      cell(7005.25, 0, 12, 0), // within 4 ticks (7005..7006), beyond prior high
      cell(7005.5, 99, 15, 0), // bid flow excluded; ask counted
      cell(7005.75, 0, 0, 100), // neutral volume excluded
      cell(7006, 0, 8, 0),
    ],
    { direction: 'up', sessionKey: 'rth:2025-06-16' },
  );
  const nextDown = makeBar(3, 7006, 7004, 7004, [], {
    direction: 'down',
    sessionKey: 'rth:2025-06-16',
  });

  const estimate = evaluatePivotStopRun(pivot, nextDown, prior, {
    tickSize: 0.25,
    proximityTicks: 4,
    minContracts: 10,
  });
  assert.ok(estimate);
  assert.equal(estimate.lower, undefined);
  const upper = estimate.upper;
  assert.equal(upper.contracts, 35);
  assert.equal(upper.extremePrice, 7006);
  assert.equal(upper.triggerPrice, 7005);
  assert.equal(upper.proximityTicks, 4);
  assert.equal(upper.proximityBoundary, 7005);
  assert.equal(upper.rotated, true);
  assert.equal(upper.sweepBarSeq, 2);
  assert.equal(upper.rotationBarSeq, 3);
  assert.equal(upper.rejected, true); // next bar closed back inside prior range
  assert.equal(estimate.lower, undefined);

  // Narrower proximity windows count progressively fewer ticks near the extreme.
  const twoTicks = evaluatePivotStopRun(pivot, nextDown, prior, {
    tickSize: 0.25,
    proximityTicks: 2,
    minContracts: 10,
  });
  assert.equal(twoTicks.upper.contracts, 23); // 7005.5 + 7006
  const oneTick = evaluatePivotStopRun(pivot, nextDown, prior, {
    tickSize: 0.25,
    proximityTicks: 1,
    minContracts: 1,
  });
  assert.equal(oneTick.upper.contracts, 8);
  assert.equal(
    evaluatePivotStopRun(pivot, nextDown, prior, {
      tickSize: 0.25,
      proximityTicks: 1,
      minContracts: 9,
    }),
    null,
  );

  // A down continuation does not confirm the pivot; missing tickSize is rejected.
  const nextUp = makeBar(3, 7007, 7005, 7007, [], { direction: 'up' });
  assert.equal(evaluatePivotStopRun(pivot, nextUp, prior, { tickSize: 0.25 }), null);
  assert.equal(evaluatePivotStopRun(pivot, nextDown, prior, { focus: 1 } as any), null);
  assert.equal(
    evaluatePivotStopRun(pivot, nextDown, prior, { tickSize: 0.25, proximityTicks: 4, rejectedOnly: true, minContracts: 10 })
      ?.upper?.contracts,
    35,
  );
  // Next close outside the prior range is not a rejected rotation.
  const nextDownOutside = makeBar(3, 7006, 7005.5, 7005.5, [], { direction: 'down' });
  const notRejected = evaluatePivotStopRun(pivot, nextDownOutside, prior, {
    tickSize: 0.25,
    proximityTicks: 4,
    minContracts: 10,
  });
  assert.equal(notRejected.upper.rejected, false);
  assert.equal(
    evaluatePivotStopRun(pivot, nextDownOutside, prior, {
      tickSize: 0.25,
      proximityTicks: 4,
      minContracts: 10,
      rejectedOnly: true,
    }),
    null,
  );
});

test('lower pivot stop counts bid volume within N ticks of the pivot low and excludes non-sweep volume', () => {
  const prior = [makeBar(1, 7005, 6995, 7000)];
  const pivot = makeBar(
    2,
    7000,
    6994,
    6994,
    [
      cell(6997, 100, 0, 0), // old accumulation above the band
      cell(6995.5, 9, 0, 0), // within band but not strictly below prior low
      cell(6994.75, 10, 0, 0), // counted
      cell(6994.25, 14, 500, 0), // ask flow excluded
      cell(6994, 16, 0, 0),
    ],
    { direction: 'down' },
  );
  const nextUp = makeBar(3, 6996, 6994, 6995.5, [], { direction: 'up' });
  const estimate = evaluatePivotStopRun(pivot, nextUp, prior, {
    tickSize: 0.25,
    proximityTicks: 4,
    minContracts: 10,
  });
  assert.ok(estimate);
  assert.equal(estimate.upper, undefined);
  const lower = estimate.lower;
  assert.equal(lower.contracts, 40);
  assert.equal(lower.extremePrice, 6994);
  assert.equal(lower.triggerPrice, 6995);
  assert.equal(lower.proximityBoundary, 6995);
  assert.equal(lower.rejected, true); // close 6995.5 back above prior low 6995
  const twoTicks = evaluatePivotStopRun(pivot, nextUp, prior, {
    tickSize: 0.25,
    proximityTicks: 2,
    minContracts: 10,
  });
  assert.equal(twoTicks.lower.contracts, 30); // 6994.25 + 6994
  const nextDown = makeBar(3, 6994, 6992, 6992, [], { direction: 'down' });
  assert.equal(evaluatePivotStopRun(pivot, nextDown, prior, { tickSize: 0.25 }), null);
});

test('computeStopRuns attaches upper stops to the pivot bar only after a following down rotation', () => {
  const prior = makeBar(1, 7005, 6995, 7000);
  const pivot = {
    ...makeBar(2, 7006, 7000, 7006, [cell(7005.5, 0, 12), cell(7004, 0, 200)]),
    direction: 'up',
    sessionKey: 'rth:2025-06-16',
  };
  const downTarget = {
    ...makeBar(3, 7006, 7003, 7003),
    direction: 'down',
    open: 7006,
    close: 7003,
    sessionKey: 'rth:2025-06-16',
  };
  const options = { lookbackBars: 1, minContracts: 10, tickSize: 0.25, proximityTicks: 4 };
  const upperMap = computeStopRuns([prior, pivot, downTarget], options);
  assert.equal(upperMap.has(3), false);
  assert.equal(upperMap.has(2), true);
  const upper = upperMap.get(2)?.upper;
  assert.ok(upper);
  assert.equal(upper.contracts, 12);
  assert.equal(upper.rotated, true);
  assert.equal(upper.sweepBarSeq, 2);
  assert.equal(upper.rotationBarSeq, 3);
  assert.equal(upperMap.get(2)?.lower, undefined);
  assert.equal(upperMap.get(3), undefined);

  // A continuation/up bar does not confirm the pivot.
  const upTarget = { ...makeBar(3, 7007, 7005, 7007), direction: 'up', sessionKey: 'rth:2025-06-16' };
  assert.equal(computeStopRuns([prior, pivot, upTarget], options).size, 0);
  // An unresolved final pivot is not shown until it rotates.
  assert.equal(computeStopRuns([prior, pivot], options).size, 0);
  // Session boundary does not confirm a pivot.
  const nextSession = {
    ...makeBar(3, 7006, 7003, 7003),
    direction: 'down',
    sessionKey: 'evening:2025-06-16',
  };
  assert.equal(computeStopRuns([prior, pivot, nextSession], options).size, 0);
});

test('computeStopRuns attaches lower stops to the pivot bar only after a following up rotation', () => {
  const prior = { ...makeBar(1, 7000, 6995, 6996), direction: 'down' };
  // Need prior low 6995, pivot low 6994; pivoting prior bar high/low is fine.
  const pivot = {
    ...makeBar(2, 7000, 6994, 6994, [cell(6994.5, 14), cell(6993, 300)]),
    direction: 'down',
  };
  const upTarget = { ...makeBar(3, 6996, 6994, 6996), direction: 'up' };
  const options = { lookbackBars: 1, minContracts: 10, tickSize: 0.25, proximityTicks: 4 };
  const lowerMap = computeStopRuns([prior, pivot, upTarget], options);
  assert.equal(lowerMap.has(3), false);
  const lower = lowerMap.get(2)?.lower;
  assert.ok(lower);
  assert.equal(lower.contracts, 14);
  assert.equal(lower.rotated, true);
  assert.equal(lower.sweepBarSeq, 2);
  const downTarget = { ...makeBar(3, 6995, 6992, 6992), direction: 'down' };
  assert.equal(computeStopRuns([prior, pivot, downTarget], options).size, 0);
});

test('computeStopRuns respects lookback windows and MBO exhaustion callback on the pivot bar', () => {
  const bar1 = { ...makeBar(1, 7010, 6990, 7000), direction: 'up' };
  const bar2 = { ...makeBar(2, 7005, 6995, 7000), direction: 'down' };
  const bar3 = {
    ...makeBar(3, 7006, 6994, 7004, [cell(7005.5, 0, 12), cell(6994.5, 11, 0)]),
    direction: 'up',
  };
  const bar4Down = { ...makeBar(4, 7005, 7002, 7002), direction: 'down' };
  const options = { tickSize: 0.25, proximityTicks: 4, minContracts: 10 };
  const withLookback1 = computeStopRuns([bar1, bar2, bar3, bar4Down], {
    ...options,
    lookbackBars: 1,
  });
  const estimate = withLookback1.get(3);
  assert.ok(estimate);
  assert.equal(estimate.upper.contracts, 12);
  assert.equal(estimate.upper.triggerPrice, 7005);
  assert.equal(estimate.upper.lookbackBars, 1);
  assert.equal(estimate.upper.sweepBarSeq, 3);
  assert.equal(estimate.lower, undefined);
  assert.equal(withLookback1.has(4), false);
  assert.equal(withLookback1.has(1), false);
  assert.equal(withLookback1.has(2), false);

  // With two prior bars, 7010/6990 block both sweeps.
  const withLookback2 = computeStopRuns([bar1, bar2, bar3, bar4Down], {
    ...options,
    lookbackBars: 2,
  });
  assert.equal(withLookback2.has(3), false);

  // MBO callback runs on the pivot bar (not the rotation target) and can
  // promote a non-rejected sweep for rejectedOnly mode. The down bar closes
  // above the prior high so the close itself is not a rejection.
  const sweepPrior = { ...makeBar(1, 7005, 6995, 7000), direction: 'up' };
  const breakoutSweep = {
    ...makeBar(2, 7006, 7000, 7006, [cell(7005.5, 0, 12)]),
    direction: 'up',
  };
  const targetDown = { ...makeBar(3, 7006, 7005.5, 7005.5), direction: 'down' };
  const filteredOut = computeStopRuns([sweepPrior, breakoutSweep, targetDown], {
    ...options,
    lookbackBars: 1,
    rejectedOnly: true,
  });
  assert.equal(filteredOut.has(2), false);
  const seenSeqs: number[] = [];
  const confirmed = computeStopRuns([sweepPrior, breakoutSweep, targetDown], {
    ...options,
    lookbackBars: 1,
    rejectedOnly: true,
    getMboExhaustion: (bar: any) => {
      seenSeqs.push(bar.seq);
      return { buyerExhaustion: true };
    },
  });
  const upper = confirmed.get(2)?.upper;
  assert.ok(upper);
  assert.equal(upper.rejected, true);
  assert.equal(upper.mboExhausted, true);
  assert.equal(upper.rotated, true);
  assert.equal(seenSeqs.includes(2), true);
  assert.equal(seenSeqs.includes(3), false);
});

test('describeStopRun formats pivot proximity estimates and caveat for tooltips', () => {
  const text = describeStopRun(
    {
      upper: {
        side: 'upper',
        triggerPrice: 7001.25,
        extremePrice: 7002,
        proximityTicks: 4,
        contracts: 35,
        rejected: true,
        mboExhausted: true,
        rotated: true,
        sweepBarSeq: 7,
      },
      lower: {
        side: 'lower',
        triggerPrice: 6999,
        extremePrice: 6998,
        proximityTicks: 4,
        contracts: 30,
        rejected: false,
        mboExhausted: false,
        rotated: true,
        sweepBarSeq: 9,
      },
    },
    {
      formatPrice: (value: number) => value.toFixed(2),
      formatContracts: (value: number) => `${value}`,
    },
  );
  assert.match(
    text,
    /Estimated short stops \(buy stops above\): ~35 contracts · pivot 7002\.00 · trigger 7001\.25 · within 4 ticks of pivot · rejected rotation · pivot bar #7 · MBO exhaustion confirmation/,
  );
  assert.match(text, /Estimated long stops \(sell stops below\): ~30 contracts/);
  assert.match(text, /within 4 ticks of pivot · rotated sweep · pivot bar #9/);
  assert.match(text, /confirmed rotation pivot/);
  assert.match(text, /resting stops are not published/);
  assert.equal(describeStopRun(null), '');
});

test('stop-run and rotation formation settings normalize with safe defaults', () => {
  assert.equal(DEFAULT_SETTINGS.footprint.showStopRuns, true);
  assert.equal(DEFAULT_SETTINGS.footprint.stopRejectedOnly, false);
  assert.equal(DEFAULT_SETTINGS.footprint.stopMinContracts, 10);
  assert.equal(DEFAULT_SETTINGS.footprint.stopLookbackBars, 3);
  assert.equal(DEFAULT_SETTINGS.footprint.stopProximityTicks, 4);
  assert.equal(DEFAULT_SETTINGS.footprint.rotationMode, 'confirmed');
  assert.equal(DEFAULT_SETTINGS.footprint.minLegTicks, 8);
  assert.equal(DEFAULT_SETTINGS.footprint.retracePct, 33);

  const normalized = normalizeSettings({
    footprint: {
      showStopRuns: false,
      stopRejectedOnly: true,
      stopMinContracts: 0,
      stopLookbackBars: 999,
      stopProximityTicks: 9999,
      rotationMode: 'bogus',
      rotationTicks: 10,
      minLegTicks: 4,
      retracePct: 999,
    },
  });
  assert.equal(normalized.footprint.showStopRuns, false);
  assert.equal(normalized.footprint.stopRejectedOnly, true);
  assert.equal(normalized.footprint.stopMinContracts, DEFAULT_SETTINGS.footprint.stopMinContracts);
  assert.equal(normalized.footprint.stopLookbackBars, DEFAULT_SETTINGS.footprint.stopLookbackBars);
  assert.equal(normalized.footprint.stopProximityTicks, DEFAULT_SETTINGS.footprint.stopProximityTicks);
  assert.equal(normalized.footprint.rotationMode, 'confirmed');
  assert.equal(normalized.footprint.rotationTicks, 10);
  assert.equal(normalized.footprint.minLegTicks, 10); // clamped to at least rotationTicks
  assert.equal(normalized.footprint.retracePct, DEFAULT_SETTINGS.footprint.retracePct);

  const custom = normalizeSettings({
    footprint: {
      stopMinContracts: 50,
      stopLookbackBars: 5,
      stopProximityTicks: 6,
      rotationMode: 'fast',
      minLegTicks: 12,
      retracePct: 50,
    },
  });
  assert.equal(custom.footprint.stopMinContracts, 50);
  assert.equal(custom.footprint.stopLookbackBars, 5);
  assert.equal(custom.footprint.stopProximityTicks, 6);
  assert.equal(custom.footprint.rotationMode, 'fast');
  assert.equal(custom.footprint.minLegTicks, 12);
  assert.equal(custom.footprint.retracePct, 50);
});
