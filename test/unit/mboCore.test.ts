import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFootprintDisplayRows } from '../../public/footprint-core.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../../public/settings-core.js';
import {
  annotateFootprintMbo,
  buildMboActivityIndex,
  describeFootprintMbo,
  describeMboLevelActivity,
  mergeMboActivityBuckets,
} from '../../public/mbo-core.js';

function activityCell(overrides = {}) {
  return {
    price: 5000,
    bidAddedSize: 0,
    bidRemovedSize: 0,
    bidConsumedSize: 0,
    bidPulledSize: 0,
    bidRefillCount: 0,
    askAddedSize: 0,
    askRemovedSize: 0,
    askConsumedSize: 0,
    askPulledSize: 0,
    askRefillCount: 0,
    buyVolume: 0,
    sellVolume: 0,
    unknownVolume: 0,
    trades: 0,
    lastAtMs: 0,
    ...overrides,
  };
}

test('footprint MBO overlay settings normalize with safe defaults', () => {
  assert.equal(DEFAULT_SETTINGS.footprint.showMboOverlay, true);
  assert.equal(DEFAULT_SETTINGS.footprint.mboMinVolume, 10);
  const normalized = normalizeSettings({
    footprint: { showMboOverlay: false, mboMinVolume: 0 },
  });
  assert.equal(normalized.footprint.showMboOverlay, false);
  assert.equal(normalized.footprint.mboMinVolume, DEFAULT_SETTINGS.footprint.mboMinVolume);
  const custom = normalizeSettings({ footprint: { mboMinVolume: 25 } });
  assert.equal(custom.footprint.mboMinVolume, 25);
  assert.equal(custom.footprint.showMboOverlay, true);
});

test('describeMboLevelActivity classifies absorption, fill, pull, refill and wall markers', () => {
  const level = {
    price: 7000,
    size: 25,
    orderCount: 2,
    orders: [
      { orderId: 'small', side: 'buy', price: 7000, size: 5, priority: '1' },
      { orderId: 'big', side: 'buy', price: 7000, size: 20, priority: '2' },
    ],
    activity: {
      windowMs: 5000,
      addedSize: 10,
      addedOrders: 2,
      removedSize: 14,
      removedOrders: 2,
      changedOrders: 1,
      consumedSize: 12,
      pulledSize: 2,
      pullRatio: 0.1429,
      refillCount: 2,
      largestOrderSize: 20,
      buyVolume: 4,
      sellVolume: 30,
      lastEventType: 'refill',
      lastEventAtMs: 1_000,
    },
  };
  const summary = describeMboLevelActivity(level, 'buy', { nowMs: 2_000 });
  assert.equal(summary.hasActivity, true);
  assert.equal(summary.recent, true);
  assert.equal(summary.absorption, true);
  assert.equal(summary.largestOrder?.orderId, 'big');
  assert.equal(summary.largestSize, 20);
  assert.equal(summary.wall?.orderId, 'big');
  assert.equal(summary.eventType, 'consume');
  assert.deepEqual(
    summary.tags.map((tag) => tag.code),
    ['ABS', 'REFILL', 'FILL', 'PULL'],
  );
  assert.match(summary.title, /Largest order big/);

  // Expired activity is hidden even if the client snapshot was not refreshed.
  const expired = describeMboLevelActivity(level, 'buy', { nowMs: 8_000 });
  assert.equal(expired.hasActivity, false);
  assert.equal(expired.recent, false);
  assert.equal(expired.tags.length, 0);
  assert.equal(expired.wall?.orderId, 'big');

  // Single large order counts as a wall; small single order does not.
  const singleLarge = describeMboLevelActivity(
    { price: 7000, size: 12, orders: [{ orderId: 'solo', size: 12, priority: '1' }] },
    'buy',
  );
  assert.equal(singleLarge.wall?.orderId, 'solo');
  const singleSmall = describeMboLevelActivity(
    { price: 7000, size: 2, orders: [{ orderId: 'tiny', size: 2, priority: '1' }] },
    'buy',
  );
  assert.equal(singleSmall.wall, null);

  // Truncated FIFO previews still detect the true largest order/wall via
  // largestOrders and use orderCount (not preview length) for the average.
  const truncated = describeMboLevelActivity(
    {
      price: 7000,
      size: 200,
      orderCount: 100,
      ordersTruncated: true,
      orders: [
        { orderId: 'front1', size: 1, priority: '1' },
        { orderId: 'front2', size: 2, priority: '2' },
      ],
      largestOrders: [
        { orderId: 'front2', size: 2, priority: '2' },
        { orderId: 'whale', size: 24, priority: '99' },
      ],
    },
    'buy',
  );
  assert.equal(truncated.largestOrder?.orderId, 'whale');
  assert.equal(truncated.largestSize, 24);
  assert.equal(truncated.wall?.orderId, 'whale');

  // Pull-only activity on a bid level (side buy uses sell aggression volume).
  const pullOnly = describeMboLevelActivity(
    {
      price: 6999.75,
      size: 4,
      orders: [{ orderId: 'rest', size: 4, priority: '5' }],
      activity: {
        windowMs: 5000,
        addedSize: 0,
        addedOrders: 0,
        removedSize: 6,
        removedOrders: 1,
        changedOrders: 0,
        consumedSize: 0,
        pulledSize: 6,
        pullRatio: 1,
        refillCount: 0,
        largestOrderSize: 4,
        buyVolume: 0,
        sellVolume: 0,
        lastEventType: 'pull',
        lastEventAtMs: 5_000,
      },
    },
    'buy',
    { nowMs: 5_500 },
  );
  assert.equal(pullOnly.absorption, false);
  assert.deepEqual(
    pullOnly.tags.map((tag) => tag.code),
    ['PULL'],
  );
  assert.equal(pullOnly.eventType, 'pull');
  assert.equal(pullOnly.recent, true);
});

test('activity bucket merging and indexing replaces same-second buckets and prunes old history', () => {
  const seconds = 1_790_000_000;
  const map = new Map();
  mergeMboActivityBuckets(map, [
    { time: seconds, levels: [activityCell({ price: 5000, bidConsumedSize: 2 })] },
    { time: seconds, levels: [activityCell({ price: 5000, bidConsumedSize: 5, bidPulledSize: 1 })] },
    { time: seconds - 200_000, levels: [activityCell({ price: 4999, bidAddedSize: 1 })] },
  ]);
  assert.equal(map.has(seconds - 200_000), false);
  assert.equal(map.get(seconds).levels[0].bidConsumedSize, 5);

  const index = buildMboActivityIndex([
    { time: seconds + 2, levels: [activityCell({ price: 5000.25, askAddedSize: 3 })] },
    { time: seconds, levels: [activityCell({ price: 5000, bidAddedSize: 2 }), activityCell({ price: 5000, sellVolume: 7 })] },
  ]);
  assert.deepEqual(index.times, [seconds, seconds + 2]);
  assert.equal(index.byTime.get(seconds).get(5000).bidAddedSize, 2);
  assert.equal(index.byTime.get(seconds).get(5000).sellVolume, 7);
});

function makeBar(overrides = {}) {
  return {
    seq: 1,
    startTimeMs: 1_790_000_000_000,
    endTimeMs: 1_790_000_004_000,
    open: 5000,
    high: 5000.75,
    low: 5000,
    close: 5000.75,
    cells: [
      { price: 5000, bidVolume: 20, askVolume: 0, neutralVolume: 0, trades: 1 },
      { price: 5000.75, bidVolume: 0, askVolume: 30, neutralVolume: 0, trades: 1 },
    ],
    ...overrides,
  };
}

test('annotateFootprintMbo identifies bid/ask absorption and ignores pull-only rows as signals', () => {
  const seconds = 1_790_000_000;
  const bar = makeBar({ close: 5000.25, high: 5000.75 });
  const rows = buildFootprintDisplayRows(bar, 0.25, 1);
  const index = buildMboActivityIndex([
    {
      time: seconds,
      levels: [
        activityCell({
          price: 5000,
          bidConsumedSize: 12,
          bidAddedSize: 10,
          bidPulledSize: 2,
          bidRefillCount: 1,
          bidRemovedSize: 14,
          sellVolume: 20,
          trades: 4,
        }),
        activityCell({
          price: 5000.75,
          askConsumedSize: 20,
          askPulledSize: 4,
          askAddedSize: 15,
          askRefillCount: 2,
          askRemovedSize: 24,
          buyVolume: 30,
          trades: 5,
        }),
      ],
    },
    // Outside the bar time window; must not be counted.
    {
      time: seconds + 10,
      levels: [activityCell({ price: 5000, bidConsumedSize: 99, bidAddedSize: 99, bidRefillCount: 9, sellVolume: 99 })],
    },
  ]);
  const annotated = annotateFootprintMbo(rows, {
    bar,
    index,
    tickSize: 0.25,
    ticksPerRow: 1,
    minVolume: 10,
  });
  const lowRow = annotated.find((row) => row.price === 5000);
  const highRow = annotated.find((row) => row.price === 5000.75);
  const midRow = annotated.find((row) => row.price === 5000.25);
  assert.ok(lowRow?.mbo);
  assert.equal(lowRow.mbo.available, true);
  assert.equal(lowRow.mbo.bidAbsorption, true);
  assert.equal(lowRow.mbo.absorption, 'bid');
  assert.equal(lowRow.mbo.sellVolume, 20);
  assert.equal(lowRow.mbo.bidConsumedSize, 12);
  assert.ok(lowRow.mbo.absorptionScore > 0);
  assert.ok(highRow?.mbo);
  assert.equal(highRow.mbo.askAbsorption, true);
  assert.equal(highRow.mbo.absorption, 'ask');
  assert.equal(highRow.mbo.buyVolume, 30);
  assert.equal(midRow?.mbo, null);
  assert.equal('pull' in lowRow.mbo, false);
  assert.equal('bidPull' in lowRow.mbo, false);

  const text = describeFootprintMbo(lowRow.mbo);
  assert.match(text, /Bid absorption/);
  assert.match(text, /consumed 12/);
});

test('annotateFootprintMbo marks seller/buyer exhaustion into rejected extremes without pull markers', () => {
  const seconds = 1_790_000_000;
  const index = buildMboActivityIndex([
    {
      time: seconds,
      levels: [
        activityCell({
          price: 5000,
          bidConsumedSize: 20,
          bidPulledSize: 10,
          bidRemovedSize: 30,
          sellVolume: 30,
          trades: 5,
        }),
        activityCell({
          price: 5000.75,
          askConsumedSize: 18,
          askPulledSize: 8,
          askRemovedSize: 26,
          buyVolume: 28,
          trades: 5,
        }),
        activityCell({
          price: 5000.5,
          bidPulledSize: 9,
          bidRemovedSize: 9,
          sellVolume: 0,
        }),
      ],
    },
  ]);
  // Close inside the range rejects both extremes.
  const rejectedBar = makeBar({ open: 5000.5, close: 5000.5, high: 5000.75, low: 5000 });
  const rows = buildFootprintDisplayRows(rejectedBar, 0.25, 1);
  const annotated = annotateFootprintMbo(rows, {
    bar: rejectedBar,
    index,
    tickSize: 0.25,
    ticksPerRow: 1,
    minVolume: 10,
  });
  const lowRow = annotated.find((row) => row.rowIndex === 20_000);
  const highRow = annotated.find((row) => row.rowIndex === 20_003);
  const midRow = annotated.find((row) => row.rowIndex === 20_002);
  assert.ok(lowRow?.mbo);
  assert.equal(lowRow.mbo.sellerExhaustion, true);
  assert.equal(lowRow.mbo.exhaustion, 'sell');
  assert.equal(lowRow.mbo.bidAbsorption, false);
  assert.ok(lowRow.mbo.exhaustionScore > 0);
  assert.ok(highRow?.mbo);
  assert.equal(highRow.mbo.buyerExhaustion, true);
  assert.equal(highRow.mbo.exhaustion, 'buy');
  assert.equal(highRow.mbo.askAbsorption, false);
  // Pull-only activity no longer produces a Footprint signal or marker.
  assert.ok(midRow?.mbo);
  assert.equal(midRow.mbo.absorption, null);
  assert.equal(midRow.mbo.exhaustion, null);
  assert.equal('pull' in midRow.mbo, false);
  assert.equal('bidPull' in midRow.mbo, false);
  assert.equal(midRow.mbo.bidPulledSize, 9);
  const lowText = describeFootprintMbo(lowRow.mbo);
  assert.match(lowText, /Seller exhaustion/);
  assert.doesNotMatch(lowText, /liquidity pull/i);

  // If the bar closes at its low, the low row no longer signals seller exhaustion.
  const closingLowBar = makeBar({ open: 5000.5, close: 5000, high: 5000.75, low: 5000 });
  const closingRows = buildFootprintDisplayRows(closingLowBar, 0.25, 1);
  const closingAnnotated = annotateFootprintMbo(closingRows, {
    bar: closingLowBar,
    index,
    tickSize: 0.25,
    ticksPerRow: 1,
    minVolume: 10,
  });
  const closingLowRow = closingAnnotated.find((row) => row.rowIndex === 20_000);
  assert.equal(closingLowRow?.mbo?.sellerExhaustion, false);
});

test('annotateFootprintMbo groups ticks per row, respects minVolume and handles missing data', () => {
  const seconds = 1_790_000_000;
  const bar = makeBar({ close: 5000.5 });
  const rows = buildFootprintDisplayRows(bar, 0.25, 4);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].priceLow, 5000);
  assert.equal(rows[0].priceHigh, 5000.75);
  const index = buildMboActivityIndex([
    {
      time: seconds,
      levels: [
        activityCell({ price: 5000, bidConsumedSize: 6, bidAddedSize: 6, sellVolume: 8 }),
        activityCell({ price: 5000.75, bidConsumedSize: 2, bidAddedSize: 2, sellVolume: 8 }),
      ],
    },
  ]);
  const annotated = annotateFootprintMbo(rows, {
    bar,
    index,
    tickSize: 0.25,
    ticksPerRow: 4,
    minVolume: 10,
  });
  assert.ok(annotated[0].mbo);
  assert.equal(annotated[0].mbo.bidConsumedSize, 8);
  assert.equal(annotated[0].mbo.sellVolume, 16);
  // Per-cell volume is below minVolume before aggregation; wait: grouped total
  // volume is 16 so the bid absorption triggers on aggregated values.
  assert.equal(annotated[0].mbo.bidAbsorption, true);

  // Higher threshold suppresses the signal.
  const suppressed = annotateFootprintMbo(rows, {
    bar,
    index,
    tickSize: 0.25,
    ticksPerRow: 4,
    minVolume: 100,
  });
  assert.equal(suppressed[0].mbo.bidAbsorption, false);
  assert.equal(suppressed[0].mbo.absorption, null);

  // No activity index returns rows with null mbo.
  const noIndex = annotateFootprintMbo(rows, { bar, tickSize: 0.25 });
  assert.equal(noIndex[0].mbo, null);

  // Pull-only buckets stay unannotated as signals (raw metrics are retained).
  const pullOnly = annotateFootprintMbo(rows, {
    bar,
    index: buildMboActivityIndex([
      { time: seconds, levels: [activityCell({ price: 5000, bidPulledSize: 30, bidRemovedSize: 30 })] },
    ]),
    tickSize: 0.25,
    ticksPerRow: 4,
    minVolume: 10,
  });
  assert.ok(pullOnly[0].mbo);
  assert.equal(pullOnly[0].mbo.absorption, null);
  assert.equal(pullOnly[0].mbo.exhaustion, null);
  assert.equal('pull' in pullOnly[0].mbo, false);

  // Trade-only buckets carry no order-flow evidence, so rows stay unannotated.
  const tradeOnly = annotateFootprintMbo(rows, {
    bar,
    index: buildMboActivityIndex([
      { time: seconds, levels: [activityCell({ price: 5000, buyVolume: 20, sellVolume: 5, trades: 3 })] },
    ]),
    tickSize: 0.25,
    ticksPerRow: 4,
    minVolume: 10,
  });
  assert.equal(tradeOnly[0].mbo, null);
});
