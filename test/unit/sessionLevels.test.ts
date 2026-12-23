import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeSessionMinutes } from '../../src/domain/sessionLevels.js';
import {
  VolumeProfileEngine,
  ctWallTimeToEpochMs,
  getMarketSessionContext,
} from '../../src/domain/valueArea.js';
import type { FootprintMinute, ValueAreaBucket, ValueAreaLevel } from '../../src/domain/types.js';

const TICK = 0.25;

function minute(
  timeSec: number,
  ohlc: [number, number, number, number],
  cells: Array<[number, number]>,
): FootprintMinute {
  return {
    time: timeSec,
    open: ohlc[0],
    high: ohlc[1],
    low: ohlc[2],
    close: ohlc[3],
    volume: cells.reduce((sum, [, volume]) => sum + volume, 0),
    trades: cells.length,
    levels: cells.map(([price, volume]) => ({
      price,
      bidVolume: 0,
      askVolume: 0,
      neutralVolume: volume,
    })),
    complete: true,
    source: 'rithmic-profile',
  };
}

function assertClose(actual: number | null | undefined, expected: number, epsilon = 1e-9): void {
  assert.notEqual(actual, null);
  assert.notEqual(actual, undefined);
  assert.ok(Math.abs(Number(actual) - expected) <= epsilon, `expected ${expected}, got ${actual}`);
}

function levelsFromPrices(entries: Array<[number, number]>): ValueAreaLevel[] {
  return entries.map(([price, volume]) => ({ price, volume }));
}

test('summarizeSessionMinutes computes OHLC, VWAP, POC tie-break and minute VWAP points', () => {
  const start = Date.UTC(2026, 11, 17, 14, 30, 0);
  const startSec = start / 1000;
  const minutes = [
    minute(startSec, [7000, 7002, 6999, 7001], [[7000, 10], [7002, 10]]),
    minute(startSec + 15 * 60, [7001, 7006, 7001, 7005], [[7005, 5]]),
    minute(startSec + 59 * 60, [7004, 7008, 7004, 7007], [[7008, 5]]),
    minute(startSec + 60 * 60, [7007, 7020, 7007, 7015], [[7020, 5]]),
  ];
  const summary = summarizeSessionMinutes(minutes, TICK, {
    ibStartMs: start,
    ibEndMs: start + 60 * 60_000,
    buildVwapPoints: true,
  });

  assert.equal(summary.open, 7000);
  assert.equal(summary.high, 7020);
  assert.equal(summary.low, 6999);
  assert.equal(summary.close, 7015);
  assert.equal(summary.volume, 35);
  // POC tie between 7000 and 7002 (both 10) resolves toward the higher VWAP.
  assert.equal(summary.poc, 7002);
  const expectedVwap = (7000 * 10 + 7002 * 10 + 7005 * 5 + 7008 * 5 + 7020 * 5) / 35;
  assertClose(summary.vwap, expectedVwap);
  assert.equal(summary.ibh, 7008);
  assert.equal(summary.ibl, 6999);
  assert.equal(summary.vwapPoints.length, 4);
  assert.equal(summary.vwapPoints[0].time, startSec);
  assertClose(summary.vwapPoints[0].value, 7001);
  assert.equal(summary.vwapPoints[3].time, startSec + 60 * 60);
  assertClose(summary.vwapPoints[3].value, expectedVwap);

  // Exact tie at equal distance to VWAP resolves to the lower price.
  const tie = summarizeSessionMinutes(
    [
      minute(startSec, [7000, 7001, 6999, 7000], [[7000, 10], [7000.25, 1], [7001, 10]]),
    ],
    TICK,
  );
  assert.equal(tie.poc, 7000);
  assert.equal(summarizeSessionMinutes([], TICK).poc, null);
});

test('VolumeProfileEngine session levels follow ETH -> RTH -> break -> ETH lifecycle and freeze IB at 09:30 CT', () => {
  // Thursday 2026-12-17 CST.
  const thu0830 = Date.UTC(2026, 11, 17, 14, 30, 0);
  const thu0930 = ctWallTimeToEpochMs(2026, 12, 17, 9, 30);
  const thu1600 = Date.UTC(2026, 11, 17, 22, 0, 0);
  const thu1700 = Date.UTC(2026, 11, 17, 23, 0, 0);
  const wed1700 = Date.UTC(2026, 11, 16, 23, 0, 0);
  const thu0800 = Date.UTC(2026, 11, 17, 14, 0, 0);
  const wedRthStart = Date.UTC(2026, 11, 16, 14, 30, 0);
  const wedRthEnd = Date.UTC(2026, 11, 16, 22, 0, 0);

  let now = thu0800;
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  const context = getMarketSessionContext(now);
  assert.equal(context.active?.kind, 'evening');
  assert.equal(context.previous?.kind, 'rth');

  // Seed Wednesday RTH (historical white line) and active Wednesday evening/Thursday ETH.
  engine.seedCompletedSession({
    session: {
      kind: 'rth',
      sessionDate: '2026-12-16',
      sessionKey: 'rth:2026-12-16',
      sessionStartMs: wedRthStart,
      sessionEndMs: wedRthEnd,
    },
    levels: levelsFromPrices([[7050, 10]]),
    buckets: [
      {
        timeSec: wedRthStart / 1000,
        levels: levelsFromPrices([[7050, 10]]),
        open: 7050,
        high: 7052,
        low: 7048,
        close: 7050,
      },
    ],
    complete: true,
    source: 'rithmic-profile',
    nowMs: now,
  });
  engine.seed({
    levels: levelsFromPrices([[7000, 2], [7005, 8], [6998, 5]]),
    buckets: [
      {
        timeSec: wed1700 / 1000,
        levels: levelsFromPrices([[7000, 2]]),
        open: 7000,
        high: 7001,
        low: 6999,
        close: 7000,
      },
      {
        timeSec: (wed1700 + 3600_000) / 1000,
        levels: levelsFromPrices([[7005, 8]]),
        open: 7000,
        high: 7006,
        low: 7000,
        close: 7005,
      },
      {
        timeSec: (thu0830 - 60_000) / 1000,
        levels: levelsFromPrices([[6998, 5]]),
        open: 7005,
        high: 7005,
        low: 6998,
        close: 6998,
      },
    ],
    complete: true,
    source: 'rithmic-profile',
    coverageStartMs: wed1700,
    nowMs: now,
  });

  let levels = engine.getSessionLevels(now);
  assert.equal(levels.activeKind, 'eth');
  assert.equal(levels.rth, null, 'RTH labels hidden during ETH');
  assert.equal(levels.eth?.active, true);
  assert.equal(levels.eth?.high, 7006);
  assert.equal(levels.eth?.low, 6998);
  assert.equal(levels.eth?.mid, 7002);
  assert.equal(levels.eth?.poc, 7005);
  const ethVwap = (7000 * 2 + 7005 * 8 + 6998 * 5) / 15;
  assertClose(levels.eth?.volume, 15);
  assertClose(levels.fullVwap?.value, ethVwap);
  assert.equal(levels.fullVwap?.sessionStartMs, wed1700);
  assert.equal(levels.fullVwap?.sessionEndMs, thu1600);
  assert.equal(levels.rthVwapSeries.length, 1);
  assert.equal(levels.rthVwapSeries[0].sessionKey, 'rth:2026-12-16');
  assert.equal(levels.rthVwapSeries[0].active, false);

  // 08:30: ETH freezes; active RTH starts empty; Full VWAP still carries ETH volume.
  now = thu0830;
  assert.equal(engine.advanceClock(now), true);
  // Simulate a complete RTH seed covering the session start before live prints.
  engine.seed({
    levels: [],
    buckets: [],
    complete: true,
    source: 'rithmic-profile',
    coverageStartMs: thu0830,
    nowMs: now,
  });
  levels = engine.getSessionLevels(now);
  assert.equal(levels.activeKind, 'rth');
  assert.equal(levels.eth?.active, false);
  assert.equal(levels.eth?.high, 7006);
  assert.equal(levels.rth, null);
  assertClose(levels.fullVwap?.value, ethVwap);

  // RTH develops through the 08:30-09:30 Initial Balance window.
  now = thu0830 + 5 * 60_000;
  engine.addTrade(7000, 10, now);
  now = thu0830 + 15 * 60_000;
  engine.addTrade(7004, 5, now);
  now = ctWallTimeToEpochMs(2026, 12, 17, 9, 20);
  engine.addTrade(6998, 5, now);
  levels = engine.getSessionLevels(now);
  assert.equal(levels.rth?.open, 7000);
  assert.equal(levels.rth?.high, 7004);
  assert.equal(levels.rth?.low, 6998);
  assert.equal(levels.rth?.mid, 7001);
  assert.equal(levels.rth?.close, 6998);
  assert.equal(levels.rth?.ibh, 7004);
  assert.equal(levels.rth?.ibl, 6998);
  assert.equal(levels.rth?.ibRange, 6);
  assert.equal(levels.rth?.ibHigh2x, 7010);
  assert.equal(levels.rth?.ibLow2x, 6992);
  assert.equal(levels.rth?.ibStartMs, thu0830);
  assert.equal(levels.rth?.ibEndMs, thu0930);
  const rthVwap = (7000 * 10 + 7004 * 5 + 6998 * 5) / 20;
  assertClose(levels.rth?.vwap, rthVwap);
  assertClose(levels.fullVwap?.value, (7000 * 2 + 7005 * 8 + 6998 * 5 + 7000 * 10 + 7004 * 5 + 6998 * 5) / 35);
  const activeSeries = levels.rthVwapSeries.find((series) => series.sessionKey === 'rth:2026-12-17');
  assert.ok(activeSeries);
  assert.equal(activeSeries?.active, true);
  assert.equal(activeSeries?.points.length, 3);
  assertClose(activeSeries?.points[2].value, rthVwap);

  // After 09:30 IB/2x freeze even though RTH high and RTH MID continue moving.
  now = ctWallTimeToEpochMs(2026, 12, 17, 9, 45);
  engine.addTrade(7012, 5, now);
  levels = engine.getSessionLevels(now);
  assert.equal(levels.rth?.high, 7012);
  assert.equal(levels.rth?.mid, 7005);
  assert.equal(levels.rth?.close, 7012);
  assert.equal(levels.rth?.ibh, 7004);
  assert.equal(levels.rth?.ibl, 6998);
  assert.equal(levels.rth?.ibHigh2x, 7010);
  assert.equal(levels.rth?.ibLow2x, 6992);

  // 16:00: final RTH/Full VWAP stay visible through the break.
  now = thu1600;
  assert.equal(engine.advanceClock(now), true);
  levels = engine.getSessionLevels(now);
  assert.equal(levels.activeKind, 'closed');
  assert.equal(levels.rth?.active, false);
  assert.equal(levels.rth?.close, 7012);
  assert.equal(levels.eth?.active, false);
  assert.ok(levels.fullVwap);
  assert.equal(levels.fullVwap?.complete, true);
  assert.equal(levels.rthVwapSeries.filter((series) => series.active).length, 0);

  // 17:00: new ETH starts empty; RTH labels hide and Full VWAP resets.
  now = thu1700;
  assert.equal(engine.advanceClock(now), true);
  levels = engine.getSessionLevels(now);
  assert.equal(levels.activeKind, 'eth');
  assert.equal(levels.eth, null);
  assert.equal(levels.rth, null);
  assert.equal(levels.fullVwap, null);
  assert.equal(levels.rthVwapSeries.length, 2);
  const newEvening = engine.getSnapshot();
  assert.equal(newEvening.phase, 'empty');
  assert.equal(newEvening.sessionKind, 'evening');
  assert.equal(newEvening.sessionDate, '2026-12-17');
});

test('seeded RTH session reconstructs frozen Initial Balance and day VWAP curve after 09:30', () => {
  const thu1000 = Date.UTC(2026, 11, 17, 16, 0, 0);
  const start = Date.UTC(2026, 11, 17, 14, 30, 0);
  const startSec = start / 1000;
  const now = thu1000;
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  const context = getMarketSessionContext(now);
  assert.equal(context.active?.kind, 'rth');

  // Paired completed ETH (Wednesday 17:00 -> Thursday 08:30).
  const eth = context.previous!;
  engine.seedCompletedSession({
    session: eth,
    levels: levelsFromPrices([[6990, 20]]),
    buckets: [
      {
        timeSec: eth.sessionStartMs / 1000,
        levels: levelsFromPrices([[6990, 20]]),
        open: 6990,
        high: 6995,
        low: 6985,
        close: 6992,
      },
    ],
    complete: true,
    source: 'rithmic-profile',
    nowMs: now,
  });

  const buckets: ValueAreaBucket[] = [
    {
      timeSec: startSec,
      levels: levelsFromPrices([[7000, 10], [7002, 10]]),
      open: 7000,
      high: 7002,
      low: 6999,
      close: 7001,
    },
    {
      timeSec: startSec + 30 * 60,
      levels: levelsFromPrices([[7006, 5]]),
      open: 7001,
      high: 7006,
      low: 7001,
      close: 7005,
    },
    {
      // 09:30 minute: outside the Initial Balance window.
      timeSec: startSec + 60 * 60,
      levels: levelsFromPrices([[7020, 100]]),
      open: 7007,
      high: 7020,
      low: 7007,
      close: 7015,
    },
    {
      timeSec: startSec + 90 * 60,
      levels: levelsFromPrices([[7008, 5]]),
      open: 7015,
      high: 7016,
      low: 7008,
      close: 7008,
    },
  ];
  engine.seed({
    levels: levelsFromPrices([[7000, 10], [7002, 10], [7006, 5], [7020, 100], [7008, 5]]),
    buckets,
    complete: true,
    source: 'rithmic-profile',
    coverageStartMs: start,
    nowMs: now,
  });

  const levels = engine.getSessionLevels(now);
  assert.equal(levels.rth?.complete, true);
  assert.equal(levels.rth?.open, 7000);
  assert.equal(levels.rth?.high, 7020);
  assert.equal(levels.rth?.low, 6999);
  assert.equal(levels.rth?.mid, 7009.5);
  assert.equal(levels.rth?.close, 7008);
  assert.equal(levels.rth?.ibh, 7006);
  assert.equal(levels.rth?.ibl, 6999);
  assert.equal(levels.rth?.ibRange, 7);
  assert.equal(levels.rth?.ibHigh2x, 7013);
  assert.equal(levels.rth?.ibLow2x, 6992);
  assert.equal(levels.fullVwap?.complete, true);
  const totalPriced = 20 + 10 + 10 + 5 + 100 + 5;
  const expectedFull = (6990 * 20 + 7000 * 10 + 7002 * 10 + 7006 * 5 + 7020 * 100 + 7008 * 5) / totalPriced;
  assertClose(levels.fullVwap?.value, expectedFull);

  const series = levels.rthVwapSeries.find((entry) => entry.sessionKey === 'rth:2026-12-17');
  assert.ok(series);
  assert.equal(series?.points.length, 4);
  assert.equal(series?.active, true);
  const expectedLast = (7000 * 10 + 7002 * 10 + 7006 * 5 + 7020 * 100 + 7008 * 5) / 130;
  assertClose(series?.points[3].value, expectedLast);
});
