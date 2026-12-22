import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HEATMAP_MAX_VIEW_MS,
  LIQUIDITY_GAMMA,
  aggregateDeltaBubbles,
  aggregateHeatmapBuckets,
  analyzeBucketReference,
  buildCarriedHeatmapLevels,
  buildHeatmapSignals,
  computeLiquidityRange,
  computeLiquidityScale,
  computeLoadedLiquidityRange,
  detectIcebergs,
  detectStopSweeps,
  liquidityColorRgb,
  liquidityCurve,
  liquidityRampRgb,
  planHeatmapHistoryRequest,
  rgbCss,
} from '../../public/heatmap-core.js';
import { DEFAULT_SETTINGS, loadSettings, normalizeSettings } from '../../public/settings-core.js';

const t0 = 1_700_000_000_000;

function bucket(timeMs: number, overrides: Record<string, unknown> = {}) {
  return {
    timeMs,
    durationMs: 250,
    source: 'mbo',
    levels: [
      { price: 5000, bid: 30, ask: 0 },
      { price: 5000.25, bid: 0, ask: 25 },
    ],
    trades: [],
    flow: [],
    ...overrides,
  };
}

function flowCell(price: number, overrides: Record<string, unknown> = {}) {
  return {
    price,
    bidConsumed: 0,
    bidReplenished: 0,
    bidPulled: 0,
    bidCycles: 0,
    askConsumed: 0,
    askReplenished: 0,
    askPulled: 0,
    askCycles: 0,
    ...overrides,
  };
}

function tradeCell(price: number, overrides: Record<string, unknown> = {}) {
  return { price, buy: 0, sell: 0, unknown: 0, trades: 1, ...overrides };
}

test('liquidity ramp maps detected minimum to dark blue, then blue/light blue/yellow/red', () => {
  // Zero/absent liquidity is not drawn; the ramp itself starts at dark blue,
  // never black, so the minimum detected depth is still visible.
  assert.deepEqual(liquidityColorRgb(0, 100, 1, 5), [0, 0, 0]);
  assert.deepEqual(liquidityRampRgb(0, 1), [7, 28, 70]);
  assert.deepEqual(liquidityColorRgb(5, 100, 1, 5), [7, 28, 70]);
  const blue = liquidityRampRgb(0.4, 1);
  const lightBlue = liquidityRampRgb(0.7, 1);
  const yellow = liquidityRampRgb(0.88, 1);
  const high = liquidityColorRgb(100, 100, 1, 5);
  assert.ok(blue[2] > blue[0] && lightBlue[2] > lightBlue[0], 'low/mid levels should be blue');
  assert.ok(lightBlue[2] > blue[2] && lightBlue[1] > blue[1], 'light blue is brighter than dark blue');
  assert.ok(yellow[0] > 200 && yellow[1] > 170 && yellow[2] < 120, 'upper range should reach yellow');
  assert.deepEqual(high, [238, 48, 40]);
  assert.ok(high[0] > high[2] * 4, 'maximum liquidity should be red');
  // Brightness preserves hue/saturation instead of washing out to pastel.
  const bright = liquidityRampRgb(0.4, 2);
  assert.ok(bright[2] > blue[2]);
  assert.ok(bright[2] > bright[0] * 4, 'brightness must not desaturate blue toward white');
  const brightHigh = liquidityColorRgb(100, 100, 2, 5);
  assert.deepEqual(brightHigh, [255, 51, 43]);
  assert.ok(brightHigh[0] > brightHigh[1] * 3 && brightHigh[0] > brightHigh[2] * 3);
  assert.equal(rgbCss([1, 2, 3]), 'rgb(1, 2, 3)');
});

test('liquidity curve compresses low/mid values so only high levels reach bright colors', () => {
  assert.equal(LIQUIDITY_GAMMA, 2.2);
  assert.equal(liquidityCurve(0), 0);
  assert.equal(liquidityCurve(1), 1);
  assert.equal(liquidityCurve(0.5, 1), 0.5);
  assert.ok(liquidityCurve(0.5) < 0.25, 'mid-range liquidity stays in the dark half of the ramp');
  assert.ok(liquidityCurve(0.8) < 0.66, '80% liquidity stays below the light-blue stop');
  assert.ok(liquidityCurve(0.94) >= 0.87, 'yellow is reserved for the top ~6% of the scale');
  assert.ok(liquidityCurve(0.99) < 1, 'only the scale maximum reaches full red');
  // The curved mapping is used for cells, keeps the endpoints, and applies brightness after the curve.
  assert.deepEqual(liquidityColorRgb(5, 100, 1, 5), [7, 28, 70]);
  assert.deepEqual(liquidityColorRgb(100, 100, 1, 5), [238, 48, 40]);
  const curvedMid = liquidityColorRgb(50, 100, 1, 0);
  assert.deepEqual(curvedMid, liquidityRampRgb(liquidityCurve(0.5), 1));
  const linearMid = liquidityRampRgb(0.5, 1);
  assert.ok(curvedMid[2] < linearMid[2], 'mid-range liquidity is darker than the old linear mapping');
  assert.deepEqual(liquidityColorRgb(50, 100, 2, 0), liquidityRampRgb(liquidityCurve(0.5), 2));
});

test('liquidity range starts at the detected minimum, not zero, and uses a robust high end', () => {
  const range = computeLiquidityRange([0, 5, 10, 20, 100, 100, 100], 0.95);
  assert.equal(range.count, 6);
  assert.equal(range.min, 5);
  assert.equal(range.max, 100);
  const skewed = computeLiquidityRange([5, 10, 15, 20, 25, 30, 35, 40, 45, 500], 0.9);
  assert.equal(skewed.min, 5);
  assert.equal(skewed.max, 45, 'p90 should ignore the extreme wall at 500');
  assert.deepEqual(computeLiquidityRange([]), { min: 0, max: 1, count: 0 });
  assert.equal(computeLiquidityScale([0, 5, 10, 100, 100, 100], 0.95), 100);
  assert.equal(computeLiquidityScale([]), 1);
  // With a detected minimum of 20 contracts, 20 maps to dark blue (the floor
  // of the ramp); a zero-based scale would paint that same minimum brighter
  // blue and reserve the darkest shade for depth levels that never occur.
  const flooredMin = liquidityColorRgb(20, 100, 1, 20);
  const zeroBasedMin = liquidityColorRgb(20, 100, 1, 0);
  assert.deepEqual(flooredMin, [7, 28, 70]);
  assert.ok(zeroBasedMin[1] > flooredMin[1] && zeroBasedMin[2] > flooredMin[2]);
  // All-equal depth maps to a readable mid-blue rather than overflowing red.
  const equal = liquidityColorRgb(30, 30, 1, 30);
  assert.ok(equal[2] > equal[0]);
});

test('aggregateDeltaBubbles aggregates per price/time window and filters by N', () => {
  const buckets = [
    bucket(t0 + 0, {
      trades: [
        tradeCell(5000.25, { buy: 8, sell: 2 }),
        tradeCell(5000, { sell: 15 }),
        tradeCell(5000.5, { buy: 5 }),
      ],
    }),
    bucket(t0 + 250, { trades: [tradeCell(5000.25, { buy: 10 })] }),
    bucket(t0 + 500, { trades: [tradeCell(5000.25, { buy: 4, sell: 5 })] }),
    bucket(t0 + 750, { trades: [tradeCell(5000.25, { sell: 3, unknown: 9 })] }),
  ];
  const bubbles = aggregateDeltaBubbles(buckets, { windowMs: 1000, threshold: 10 });
  assert.equal(bubbles.length, 2);
  const green = bubbles.find((item) => item.price === 5000.25);
  assert.ok(green);
  assert.equal(green.side, 'buy');
  assert.equal(green.buy, 22);
  assert.equal(green.sell, 10);
  assert.equal(green.netDelta, 12);
  assert.equal(green.unknown, 9);
  assert.equal(green.timeMs, Math.floor((t0 + 0) / 1000) * 1000);
  const red = bubbles.find((item) => item.price === 5000);
  assert.equal(red?.side, 'sell');
  assert.equal(red?.netDelta, -15);
  assert.ok(!bubbles.some((item) => item.price === 5000.5), 'below-threshold bubble must be omitted');
  // A larger delta at the same threshold has a larger radius.
  const larger = aggregateDeltaBubbles(
    [bucket(t0, { trades: [tradeCell(5000, { sell: 100 })] })],
    { windowMs: 1000, threshold: 10 },
  );
  const smaller = aggregateDeltaBubbles(
    [bucket(t0, { trades: [tradeCell(5000, { sell: 12 })] })],
    { windowMs: 1000, threshold: 10 },
  );
  assert.ok(larger[0].radius > smaller[0].radius);
});

test('loaded liquidity range spans all prices in loaded buckets so vertical panning never shifts colors', () => {
  const buckets = [
    bucket(t0, {
      levels: [
        { price: 4990, bid: 5, ask: 0 },
        { price: 5000, bid: 20, ask: 0 },
      ],
    }),
    bucket(t0 + 250, {
      levels: [
        { price: 5025, bid: 400, ask: 0 },
        { price: 5025.25, bid: 600, ask: 0 },
        { price: 5025.5, bid: 450, ask: 50 },
        { price: 5025.75, bid: 0, ask: 500 },
        { price: 5026, bid: 520, ask: 0 },
        { price: 5026.25, bid: 480, ask: 0 },
        { price: 5026.5, bid: 510, ask: 0 },
        { price: 5026.75, bid: 490, ask: 0 },
        { price: 5027, bid: 505, ask: 0 },
        { price: 5027.25, bid: 495, ask: 0 },
      ],
    }),
  ];
  const range = computeLoadedLiquidityRange(buckets, 0.98);
  assert.equal(range.min, 5);
  assert.equal(range.count, 12);
  assert.equal(range.max, 520);
  // If only the currently visible first bucket were used the high end would be 20.
  assert.equal(computeLiquidityRange([5, 20], 1).max, 20);
  // Large data sets use a deterministic sample for the high percentile but
  // keep the exact detected minimum.
  const many = [];
  for (let i = 0; i < 2500; i += 1) {
    many.push({
      timeMs: t0 + i * 250,
      durationMs: 250,
      levels: Array.from({ length: 40 }, (_, k) => ({ price: 5000 + k * 0.25, bid: 10 + (k % 17), ask: 2 })),
    });
  }
  const sampled = computeLoadedLiquidityRange(many, 0.98, 1000);
  assert.equal(sampled.min, 12);
  assert.equal(sampled.count, 100_000);
  assert.ok(sampled.max >= 25 && sampled.max <= 28, `unexpected sampled high end ${sampled.max}`);
});

test('planHeatmapHistoryRequest sizes pages and picks adaptive column widths', () => {
  assert.deepEqual(planHeatmapHistoryRequest({ neededMs: 0, historyMs: 15 * 60_000 }), {
    limitMs: 15 * 60_000,
    targetMs: 1000,
  });
  // A small blank region is covered by the minimum page plus a 15-minute margin.
  assert.deepEqual(planHeatmapHistoryRequest({ neededMs: 5 * 60_000, historyMs: 15 * 60_000 }), {
    limitMs: 20 * 60_000,
    targetMs: 1000,
  });
  const medium = planHeatmapHistoryRequest({ neededMs: 25 * 60_000, historyMs: 15 * 60_000 });
  assert.equal(medium.limitMs, 40 * 60_000);
  assert.equal(medium.targetMs, 5000);
  const wide = planHeatmapHistoryRequest({ neededMs: 105 * 60_000, historyMs: 15 * 60_000 });
  assert.equal(wide.limitMs, 120 * 60_000);
  assert.equal(wide.targetMs, 15_000);
  const capped = planHeatmapHistoryRequest({ neededMs: 10 * 60 * 60_000, historyMs: 15 * 60_000 });
  assert.equal(capped.limitMs, HEATMAP_MAX_VIEW_MS);
  assert.equal(capped.targetMs, 15_000);
});

test('aggregateHeatmapBuckets merges live columns and preserves band/live markers', () => {
  const live = (offset: number, buy: number): any => ({
    ...bucket(t0 + offset, {
      bandLow: 4990 + offset / 10_000,
      bandHigh: 5010 + offset / 10_000,
      lastTradePrice: 5000 + offset / 1000,
      _live: true,
      levels: [{ price: 5000, bid: 10 + offset / 250, ask: 0 }],
      trades: [tradeCell(5000.25, { buy, sell: 1 })],
      flow: [flowCell(5000.25, { askConsumed: 2, askReplenished: offset === 250 ? 2 : 0, askCycles: offset === 250 ? 1 : 0 })],
    }),
  });
  const aggregated = aggregateHeatmapBuckets([live(0, 3), live(250, 4), live(500, 5), live(750, 6)], 1000);
  assert.equal(aggregated.length, 1);
  assert.equal(aggregated[0].timeMs, Math.floor(t0 / 1000) * 1000);
  assert.equal(aggregated[0].durationMs, 1000);
  assert.equal(aggregated[0]._live, true);
  assert.equal(aggregated[0].bandHigh, 5010 + 750 / 10_000);
  assert.equal(aggregated[0].lastTradePrice, 5000.75);
  assert.deepEqual(aggregated[0].levels, [{ price: 5000, bid: 13, ask: 0 }]);
  assert.equal(aggregated[0].trades[0].buy, 18);
  assert.equal(aggregated[0].trades[0].sell, 4);
  assert.equal(aggregated[0].flow[0].askCycles, 1);
  // Incomplete leading window keeps its real start time so columns never overlap.
  const partial = aggregateHeatmapBuckets([live(500, 1), live(750, 2)], 1000);
  assert.equal(partial.length, 1);
  assert.equal(partial[0].timeMs, t0 + 500);
  assert.equal(partial[0].durationMs, 500);
});

test('buildCarriedHeatmapLevels fills out-of-band prices from prior recorded values only', () => {
  const make = (timeMs: number, bandLow: number | undefined, bandHigh: number | undefined, levels: any[]) => ({
    timeMs,
    durationMs: 250,
    source: 'mbo',
    ...(bandLow !== undefined ? { bandLow } : {}),
    ...(bandHigh !== undefined ? { bandHigh } : {}),
    levels,
    trades: [],
    flow: [],
  });
  const buckets = [
    make(t0, 100, 104, [{ price: 100, bid: 5, ask: 0 }, { price: 104, bid: 0, ask: 7 }]),
    make(t0 + 250, 102, 106, [{ price: 102, bid: 3, ask: 0 }, { price: 106, bid: 0, ask: 9 }]),
    make(t0 + 500, 100, 106, [{ price: 100, bid: 8, ask: 0 }, { price: 102, bid: 3, ask: 0 }, { price: 106, bid: 0, ask: 11 }]),
    make(t0 + 750, 100, 104, [{ price: 100, bid: 9, ask: 0 }, { price: 104, bid: 4, ask: 0 }]),
    // Legacy bucket without band metadata: band inferred from its recorded levels (101..104).
    make(t0 + 1000, undefined, undefined, [{ price: 101, bid: 2, ask: 0 }, { price: 104, bid: 0, ask: 6 }]),
  ];
  const carried = buildCarriedHeatmapLevels(buckets, { priceLow: 100, priceHigh: 106, fromTimeMs: t0, toTimeMs: t0 + 2000 });
  const byTime = (timeMs: number) => new Map((carried.get(timeMs) as any[]).map((level) => [level.price, level]));
  const b1 = byTime(t0);
  assert.deepEqual([...b1.keys()].sort((a, b) => a - b), [100, 104]);
  const b2 = byTime(t0 + 250);
  // 100 is outside bucket 2's recorded band -> carried from bucket 1.
  assert.equal(b2.get(100)?.bid, 5);
  assert.equal(b2.get(100)?.carried, true);
  // 104 is inside bucket 2's band but absent -> genuinely zero, not carried.
  assert.equal(b2.has(104), false);
  assert.equal(b2.get(102)?.carried, undefined);
  const b3 = byTime(t0 + 500);
  assert.deepEqual([...b3.keys()].sort((a, b) => a - b), [100, 102, 106]);
  const b4 = byTime(t0 + 750);
  // 106 is outside bucket 4's band -> carried from bucket 3; 102 inside band and absent -> zero.
  assert.equal(b4.get(106)?.ask, 11);
  assert.equal(b4.get(106)?.carried, true);
  assert.equal(b4.has(102), false);
  assert.equal(b4.get(104)?.bid, 4);
  const b5 = byTime(t0 + 1000);
  // Legacy bucket carries top/bottom prices outside its inferred recorded span.
  assert.equal(b5.get(100)?.bid, 9);
  assert.equal(b5.get(100)?.carried, true);
  assert.equal(b5.get(106)?.ask, 11);
  assert.equal(b5.get(106)?.carried, true);
  assert.equal(b5.get(101)?.bid, 2);
  // Time-range filtering limits the result to requested buckets.
  const sliced = buildCarriedHeatmapLevels(buckets, { priceLow: 100, priceHigh: 106, fromTimeMs: t0 + 500, toTimeMs: t0 + 2000 });
  assert.deepEqual([...sliced.keys()], [t0 + 500, t0 + 750, t0 + 1000]);
  // Prices outside the queried display range are ignored.
  const narrow = buildCarriedHeatmapLevels(buckets, { priceLow: 99, priceHigh: 101, fromTimeMs: t0, toTimeMs: t0 + 2000 });
  assert.deepEqual([...new Map((narrow.get(t0) as any[]).map((l) => [l.price, l])).keys()], [100]);
});

test('detectStopSweeps finds a high sweep cluster and marks rejection', () => {
  const buckets = [
    bucket(t0 - 1000, { trades: [tradeCell(5000, { sell: 5 })] }),
    bucket(t0, {
      trades: [tradeCell(5000.25, { buy: 20 }), tradeCell(5000.5, { buy: 15 })],
      flow: [flowCell(5000.25, { askConsumed: 15 }), flowCell(5000.5, { askConsumed: 10, askReplenished: 2 })],
    }),
    bucket(t0 + 250, {
      trades: [tradeCell(5000.75, { buy: 10 })],
      levels: [{ price: 5000.5, bid: 20, ask: 0 }, { price: 5000.75, bid: 0, ask: 12 }, { price: 5001, bid: 0, ask: 10 }],
      flow: [flowCell(5000.75, { askConsumed: 10, askReplenished: 3, askPulled: 2 })],
    }),
    bucket(t0 + 750, {
      trades: [tradeCell(5000, { sell: 7 })],
      levels: [{ price: 4999.75, bid: 20, ask: 0 }, { price: 5000, bid: 10, ask: 0 }],
    }),
  ];
  const markers = detectStopSweeps(buckets, { tickSize: 0.25, minContracts: 25, burstMs: 1000, lookbackMs: 60_000 });
  assert.equal(markers.length, 1);
  const marker = markers[0];
  assert.equal(marker.kind, 'stop');
  assert.equal(marker.side, 'high');
  assert.equal(marker.price, 5000.75);
  assert.equal(marker.triggerPrice, 5000);
  assert.equal(marker.contracts, 45);
  assert.equal(marker.ticks, 3);
  assert.equal(marker.consumed, 35);
  assert.equal(marker.replenished, 5);
  assert.equal(marker.pulled, 2);
  assert.equal(marker.rejected, true);
  assert.equal(marker.status, 'rejected');
  assert.ok(marker.refillRatio < 0.2);
});

test('detectStopSweeps finds a low sweep and applies rejection/contract filters', () => {
  const buckets = [
    bucket(t0 - 1000, { trades: [tradeCell(5000, { buy: 5 })] }),
    bucket(t0, {
      trades: [tradeCell(4999.75, { sell: 20 }), tradeCell(4999.5, { sell: 15 })],
      flow: [flowCell(4999.75, { bidConsumed: 15 }), flowCell(4999.5, { bidConsumed: 10 })],
    }),
    bucket(t0 + 250, {
      trades: [tradeCell(4999.25, { sell: 10 })],
      flow: [flowCell(4999.25, { bidConsumed: 10 })],
    }),
  ];
  const markers = detectStopSweeps(buckets, { tickSize: 0.25, minContracts: 25, burstMs: 1000 });
  assert.equal(markers.length, 1);
  assert.equal(markers[0].side, 'low');
  assert.equal(markers[0].price, 4999.25);
  assert.equal(markers[0].triggerPrice, 5000);
  assert.equal(markers[0].contracts, 45);
  assert.equal(markers[0].rejected, false);
  assert.equal(markers[0].status, 'sweep');
  // Filters.
  assert.equal(detectStopSweeps(buckets, { tickSize: 0.25, minContracts: 46 }).length, 0);
  assert.equal(detectStopSweeps(buckets, { tickSize: 0.25, minContracts: 25, maxContracts: 40 }).length, 0);
  assert.equal(detectStopSweeps(buckets, { tickSize: 0.25, minContracts: 25, rejectedOnly: true }).length, 0);
  assert.equal(detectStopSweeps(buckets, { tickSize: 0.25, minContracts: 25, minTicks: 4 }).length, 0);
});

test('detectStopSweeps requires MBO consumption and rejects pull/refill dominated sweeps', () => {
  const base = [
    bucket(t0 - 1000, { trades: [tradeCell(5000, { sell: 5 })] }),
    bucket(t0, {
      trades: [tradeCell(5000.25, { buy: 20 }), tradeCell(5000.5, { buy: 20 })],
      flow: [flowCell(5000.25), flowCell(5000.5)],
    }),
  ];
  assert.equal(detectStopSweeps(base, { tickSize: 0.25, minContracts: 25 }).length, 0, 'pull-only must not mark');
  const pullOnly = [
    base[0],
    bucket(t0, {
      trades: [tradeCell(5000.25, { buy: 20 }), tradeCell(5000.5, { buy: 20 })],
      flow: [flowCell(5000.5, { askPulled: 40 })],
    }),
  ];
  assert.equal(detectStopSweeps(pullOnly, { tickSize: 0.25, minContracts: 25 }).length, 0);
  const heavyRefill = [
    base[0],
    bucket(t0, {
      trades: [tradeCell(5000.25, { buy: 20 }), tradeCell(5000.5, { buy: 20 })],
      flow: [flowCell(5000.5, { askConsumed: 20, askReplenished: 20 })],
    }),
  ];
  assert.equal(detectStopSweeps(heavyRefill, { tickSize: 0.25, minContracts: 25 }).length, 0);
  const l2 = [
    base[0],
    bucket(t0, {
      source: 'l2',
      trades: [tradeCell(5000.25, { buy: 20 }), tradeCell(5000.5, { buy: 20 })],
      flow: [flowCell(5000.5, { askConsumed: 40 })],
    }),
  ];
  assert.equal(detectStopSweeps(l2, { tickSize: 0.25, minContracts: 25 }).length, 0);
});

test('detectIcebergs flags repeated bid-side consumption/replenishment cycles', () => {
  const flow = (consumed: number, replenished: number, cycles: number, pulled = 0) =>
    flowCell(5000, {
      bidConsumed: consumed,
      bidReplenished: replenished,
      bidPulled: pulled,
      bidCycles: cycles,
    });
  const buckets = [
    bucket(t0, { flow: [flow(20, 20, 1)] }),
    bucket(t0 + 250, { flow: [flow(20, 20, 1)] }),
    bucket(t0 + 500, { flow: [flow(20, 20, 1, 5)] }),
  ];
  const markers = detectIcebergs(buckets, { tickSize: 0.25, minCycles: 3, minAbsorbed: 50 });
  assert.equal(markers.length, 1);
  const marker = markers[0];
  assert.equal(marker.kind, 'iceberg');
  assert.equal(marker.side, 'buy');
  assert.equal(marker.price, 5000);
  assert.equal(marker.absorbed, 60);
  assert.equal(marker.replenished, 60);
  assert.equal(marker.cycles, 3);
  assert.equal(marker.pulled, 5);
  assert.equal(marker.status, 'active');
  // Thresholds.
  assert.equal(detectIcebergs(buckets, { minCycles: 4, minAbsorbed: 50 }).length, 0);
  assert.equal(detectIcebergs(buckets, { minCycles: 3, minAbsorbed: 61 }).length, 0);
  // Too much pulling rejects the candidate.
  const pulled = [
    bucket(t0, { flow: [flow(20, 20, 1, 100)] }),
    bucket(t0 + 250, { flow: [flow(20, 20, 1, 100)] }),
    bucket(t0 + 500, { flow: [flow(20, 20, 1, 100)] }),
  ];
  assert.equal(detectIcebergs(pulled, { maxPullRatio: 0.6 }).length, 0);
  // Cancel/replenish activity without consumption cycles never qualifies.
  const cancels = [
    bucket(t0, { flow: [flowCell(5000, { bidPulled: 50, bidReplenished: 50, bidCycles: 0 })] }),
    bucket(t0 + 250, { flow: [flowCell(5000, { bidPulled: 50, bidReplenished: 50, bidCycles: 0 })] }),
  ];
  assert.equal(detectIcebergs(cancels, { minCycles: 1, minAbsorbed: 1 }).length, 0);
});

test('detectIcebergs ends candidates on trade-through, touch drift, L2 fallback and supports asks', () => {
  const askFlow = flowCell(5000.25, { askConsumed: 20, askReplenished: 20, askCycles: 1 });
  const buckets = [
    bucket(t0, { flow: [askFlow] }),
    bucket(t0 + 250, { flow: [askFlow] }),
    bucket(t0 + 500, { flow: [askFlow] }),
    bucket(t0 + 750, {
      trades: [tradeCell(5000.5, { buy: 5 })],
      levels: [{ price: 5000.5, bid: 10, ask: 0 }, { price: 5000.75, bid: 0, ask: 20 }],
    }),
  ];
  const markers = detectIcebergs(buckets, { tickSize: 0.25, minCycles: 3, minAbsorbed: 50 });
  assert.equal(markers.length, 1);
  assert.equal(markers[0].side, 'sell');
  assert.equal(markers[0].price, 5000.25);
  assert.equal(markers[0].status, 'ended');
  assert.equal(markers[0].endTimeMs, t0 + 750);

  const l2End = detectIcebergs(
    [
      bucket(t0, { flow: [askFlow] }),
      bucket(t0 + 250, { flow: [askFlow] }),
      bucket(t0 + 500, { flow: [askFlow] }),
      bucket(t0 + 750, { source: 'l2' }),
    ],
    { tickSize: 0.25, minCycles: 3, minAbsorbed: 50 },
  );
  assert.equal(l2End[0].status, 'ended');
});

test('bucket reference analysis and buildHeatmapSignals use normalized settings', () => {
  const refs = analyzeBucketReference([
    bucket(t0, {
      levels: [{ price: 5000, bid: 1, ask: 0 }, { price: 5000.5, bid: 0, ask: 1 }],
    }),
  ]);
  assert.equal(refs.get(t0).bestBid, 5000);
  assert.equal(refs.get(t0).bestAsk, 5000.5);
  assert.equal(refs.get(t0).mid, 5000.25);
  assert.equal(refs.get(t0).ref, 5000.25);

  const settings = normalizeSettings({
    heatmap: {
      showBubbles: false,
      showStops: false,
      showIcebergs: false,
    },
  }).heatmap;
  const signals = buildHeatmapSignals([], settings, { tickSize: 0.25 });
  assert.deepEqual(signals, { bubbles: [], stops: [], icebergs: [] });
  assert.equal(DEFAULT_SETTINGS.heatmap.brightness, 100);
  assert.equal(DEFAULT_SETTINGS.heatmap.bubbleMinContracts, 10);
  assert.equal(DEFAULT_SETTINGS.heatmap.depthTicks, 40);
});

test('heatmap settings normalize invalid values and v2 settings migrate without losing explicit choices', () => {
  const normalized = normalizeSettings({
    heatmap: {
      depthTicks: 999,
      brightness: 5,
      scaleMode: 'rainbow',
      bubbleWindowMs: 333,
      bubbleMinContracts: -4,
      stopMinContracts: 0,
      stopMaxContracts: -1,
      stopBurstMs: 100,
      icebergMinCycles: 0,
      historyMinutes: 500,
      stopMinTicks: 500,
    },
  });
  assert.equal(normalized.heatmap.depthTicks, DEFAULT_SETTINGS.heatmap.depthTicks);
  assert.equal(normalized.heatmap.brightness, DEFAULT_SETTINGS.heatmap.brightness);
  assert.equal(normalized.heatmap.scaleMode, 'auto');
  assert.equal(normalized.heatmap.bubbleWindowMs, 1000);
  assert.equal(normalized.heatmap.bubbleMinContracts, 10);
  assert.equal(normalized.heatmap.stopMinContracts, 25);
  assert.equal(normalized.heatmap.stopMaxContracts, 0);
  assert.equal(normalized.heatmap.stopBurstMs, 1000);
  assert.equal(normalized.heatmap.icebergMinCycles, 3);
  assert.equal(normalized.heatmap.historyMinutes, 15);
  assert.equal(normalized.heatmap.stopMinTicks, 2);
  const custom = normalizeSettings({
    heatmap: {
      depthTicks: 60,
      brightness: 150,
      scaleMode: 'fixed',
      scaleContracts: 900,
      bubbleWindowMs: 2000,
      stopMaxContracts: 500,
      stopRejectedOnly: true,
      icebergMinAbsorbed: 120,
      historyMinutes: 30,
    },
  });
  assert.equal(custom.heatmap.depthTicks, 60);
  assert.equal(custom.heatmap.brightness, 150);
  assert.equal(custom.heatmap.scaleMode, 'fixed');
  assert.equal(custom.heatmap.scaleContracts, 900);
  assert.equal(custom.heatmap.bubbleWindowMs, 2000);
  assert.equal(custom.heatmap.stopMaxContracts, 500);
  assert.equal(custom.heatmap.stopRejectedOnly, true);
  assert.equal(custom.heatmap.icebergMinAbsorbed, 120);
  assert.equal(custom.heatmap.historyMinutes, 30);
  // Version 2 settings load directly without re-running the legacy TPO migration.
  const v2 = {
    getItem: () =>
      JSON.stringify({ version: 2, tpo: { maxSessions: 6, letterTicks: 1 }, footprint: { rotationTicks: 7 } }),
    setItem: () => {},
  };
  const loadedV2 = loadSettings(v2);
  assert.equal(loadedV2.version, 3);
  assert.equal(loadedV2.tpo.maxSessions, 6);
  assert.equal(loadedV2.tpo.letterTicks, 1);
  assert.equal(loadedV2.footprint.rotationTicks, 7);
  assert.equal(loadedV2.heatmap.depthTicks, 40);
});
