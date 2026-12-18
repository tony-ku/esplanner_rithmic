import test from 'node:test';
import assert from 'node:assert/strict';
import {
  annotateImbalances,
  buildFootprintDisplayRows,
  computeFootprintStats,
  groupCells,
  priceToTicks,
  profileScale,
} from '../../public/footprint-core.js';

test('groupCells aggregates ticks into display rows aligned to zero', () => {
  const cells = [
    { price: 5000, bidVolume: 2, askVolume: 3, neutralVolume: 0, trades: 1 },
    { price: 5000.25, bidVolume: 1, askVolume: 4, neutralVolume: 1, trades: 2 },
    { price: 5000.75, bidVolume: 5, askVolume: 0, neutralVolume: 0, trades: 1 },
  ];
  const grouped1 = groupCells(cells, 0.25, 1);
  assert.equal(grouped1.size, 3);
  assert.deepEqual(
    [grouped1.get(priceToTicks(5000.25, 0.25)).bidVolume, grouped1.get(priceToTicks(5000.25, 0.25)).askVolume],
    [1, 4],
  );
  const grouped4 = groupCells(cells, 0.25, 4);
  assert.equal(grouped4.size, 1);
  const row = grouped4.get(Math.floor(priceToTicks(5000, 0.25) / 4));
  assert.equal(row.bidVolume, 8);
  assert.equal(row.askVolume, 7);
  assert.equal(row.neutralVolume, 1);
  assert.equal(row.trades, 4);
});

test('buildFootprintDisplayRows creates a full descending ladder including empty ticks', () => {
  const bar = {
    low: 5000,
    high: 5001,
    cells: [
      { price: 5000, bidVolume: 10, askVolume: 5, neutralVolume: 0, trades: 2 },
      { price: 5001, bidVolume: 0, askVolume: 7, neutralVolume: 0, trades: 1 },
    ],
  };
  const rows = buildFootprintDisplayRows(bar, 0.25, 1);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].price, 5001);
  assert.equal(rows[4].price, 5000);
  assert.equal(rows[0].askVolume, 7);
  assert.equal(rows[0].askTrades, 0); // trades field absent -> zero defaults
  assert.equal(rows[1].totalVolume, 0);
  assert.equal(rows[1].hasCell, false);
  assert.equal(rows[4].bidVolume, 10);

  const grouped = buildFootprintDisplayRows(bar, 0.25, 4);
  // Groups are aligned to zero: 5000..5000.75 and 5001..5001.75.
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].priceLow, 5001);
  assert.equal(grouped[0].askVolume, 7);
  assert.equal(grouped[1].priceLow, 5000);
  assert.equal(grouped[1].priceHigh, 5000.75);
  assert.equal(grouped[1].bidVolume, 10);
  assert.equal(grouped[1].askVolume, 5);
  assert.equal(grouped[1].totalVolume, 15);
});

test('annotateImbalances follows VolumeScope diagonal ask/bid rules and weak-side minimum', () => {
  const rows = [
    { rowIndex: 5, price: 103, bidVolume: 10, askVolume: 0, totalVolume: 10 },
    { rowIndex: 4, price: 102, bidVolume: 50, askVolume: 100, totalVolume: 150 },
    { rowIndex: 3, price: 101, bidVolume: 280, askVolume: 20, totalVolume: 300 },
    { rowIndex: 2, price: 100, bidVolume: 10, askVolume: 300, totalVolume: 310 },
    { rowIndex: 1, price: 99, bidVolume: 100, askVolume: 0, totalVolume: 100 },
  ];
  const annotated = annotateImbalances(rows, { imbalancePercent: 175, weakSideMin: 25 });
  // Bid imbalance: 280 bid @101 >= 175% * 100 ask @102 (above).
  assert.equal(annotated[2].bidImbalance, true);
  assert.equal(annotated[1].weakAsk, true);
  // Ask imbalance: 300 ask @100 >= 175% * 100 bid @99 (below).
  assert.equal(annotated[3].askImbalance, true);
  assert.equal(annotated[4].weakBid, true);
  // No false flag where weak side is below the minimum.
  const small = annotateImbalances(
    [
      { rowIndex: 2, price: 101, bidVolume: 0, askVolume: 10, totalVolume: 10 },
      { rowIndex: 1, price: 100, bidVolume: 200, askVolume: 0, totalVolume: 200 },
    ],
    { imbalancePercent: 175, weakSideMin: 25 },
  );
  assert.equal(small[1].bidImbalance, false);
  // Threshold is inclusive at exactly 175%.
  const exact = annotateImbalances(
    [
      { rowIndex: 2, price: 101, bidVolume: 0, askVolume: 25, totalVolume: 25 },
      { rowIndex: 1, price: 100, bidVolume: 44, askVolume: 0, totalVolume: 44 },
    ],
    { imbalancePercent: 175, weakSideMin: 25 },
  );
  assert.equal(exact[1].bidImbalance, true);
});

test('computeFootprintStats computes totals, delta and POC tie-break toward VWAP then lower price', () => {
  const rows = [
    { rowIndex: 2, price: 101, bidVolume: 10, askVolume: 10, neutralVolume: 0, totalVolume: 20 },
    { rowIndex: 1, price: 100, bidVolume: 30, askVolume: 10, neutralVolume: 0, totalVolume: 40 },
    { rowIndex: 0, price: 99, bidVolume: 0, askVolume: 0, neutralVolume: 0, totalVolume: 0 },
  ];
  const stats = computeFootprintStats(rows);
  assert.equal(stats.volume, 60);
  assert.equal(stats.bidVolume, 40);
  assert.equal(stats.askVolume, 20);
  assert.equal(stats.delta, -20);
  assert.equal(stats.deltaPct, (-20 / 60) * 100);
  assert.equal(stats.pocPrice, 100);
  const tied = computeFootprintStats([
    { rowIndex: 1, price: 100, bidVolume: 5, askVolume: 5, neutralVolume: 0, totalVolume: 10 },
    { rowIndex: 0, price: 99, bidVolume: 5, askVolume: 5, neutralVolume: 0, totalVolume: 10 },
  ]);
  // Equal volumes 10/10 -> VWAP 99.5 -> equidistant -> lower price wins.
  assert.equal(tied.pocPrice, 99);
  assert.equal(profileScale(50, 100, 'linear'), 0.5);
  assert.ok(profileScale(10, 100, 'low') > 0.1);
});
