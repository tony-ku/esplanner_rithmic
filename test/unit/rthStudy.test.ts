import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRthOpenRegime,
  emptyRthStudyRange,
  emptyRthStudyTouched,
  evaluateRthStudyTouches,
  summarizeRthStudyRange,
} from '../../src/domain/rthStudy.js';
import {
  VolumeProfileEngine,
  ctWallTimeToEpochMs,
  getMarketSessionContext,
} from '../../src/domain/valueArea.js';
import type { FootprintMinute, RthStudyReferenceLevels, ValueAreaBucket, ValueAreaLevel } from '../../src/domain/types.js';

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

function levels(entries: Array<[number, number]>): ValueAreaLevel[] {
  return entries.map(([price, volume]) => ({ price, volume }));
}

function ref(partial: Partial<RthStudyReferenceLevels>): RthStudyReferenceLevels {
  return {
    open: null,
    high: null,
    low: null,
    mid: null,
    close: null,
    poc: null,
    vah: null,
    val: null,
    ...partial,
  };
}

test('summarizeRthStudyRange separates whole-RTH and post-09:30 ranges', () => {
  const start = Date.UTC(2026, 11, 17, 14, 30, 0);
  const ibEnd = ctWallTimeToEpochMs(2026, 12, 17, 9, 30);
  const s = start / 1000;
  const range = summarizeRthStudyRange(
    [
      minute(s, [7000, 7005, 6995, 7002], [[7000, 1]]),
      minute(s + 59 * 60, [7002, 7004, 6998, 7001], [[7002, 1]]),
      minute(s + 60 * 60, [7001, 7012, 7001, 7010], [[7008, 1]]),
      minute(s + 90 * 60, [7010, 7010, 6998, 6999], [[7002, 1]]),
    ],
    ibEnd,
  );
  assert.deepEqual(range, {
    rthOpen: 7000,
    rthHigh: 7012,
    rthLow: 6995,
    postIbHigh: 7012,
    postIbLow: 6998,
  });
  assert.deepEqual(summarizeRthStudyRange([], ibEnd), {
    rthOpen: null,
    rthHigh: null,
    rthLow: null,
    postIbHigh: null,
    postIbLow: null,
  });
});

test('evaluateRthStudyTouches applies upper, lower, mid/VPOC and post-09:30 IB rules', () => {
  const eth = ref({ open: 7000, high: 7005, low: 6995, mid: 7000, poc: 7001, vah: 7004, val: 6996 });
  const ib = {
    high: 7006,
    low: 6998,
    mid: 7002,
    high15x: 7010,
    low15x: 6994,
    high2x: 7014,
    low2x: 6990,
  };
  const prevRth = ref({
    open: 6990,
    high: 6996,
    low: 6980,
    mid: 6988,
    close: 6992,
    poc: 6985,
    vah: 6994,
    val: 6982,
  });
  const preIbRange = {
    rthOpen: 7000,
    rthHigh: 7008,
    rthLow: 6997,
    postIbHigh: 7004,
    postIbLow: 7002,
  };
  let touched = evaluateRthStudyTouches({ eth, ib, prevRth, range: preIbRange, tickSize: TICK });
  assert.equal(touched.ethOpen, true);
  assert.equal(touched.ethHigh, true);
  assert.equal(touched.ethLow, false);
  assert.equal(touched.ethMid, true);
  assert.equal(touched.ethPoc, true);
  assert.equal(touched.ethVah, true);
  assert.equal(touched.ethVal, false);
  assert.equal(touched.ibHigh, false, 'IBH not hit when post-09:30 high is below it');
  assert.equal(touched.ibLow, false);
  assert.equal(touched.ibMid, true, 'IB mid is inside the post-09:30 range');
  assert.equal(touched.ibHigh15x, false);
  assert.equal(touched.ibLow15x, false);
  assert.equal(touched.ibHigh2x, false);
  assert.equal(touched.ibLow2x, false);
  assert.equal(touched.prevRthOpen, false);
  assert.equal(touched.prevRthHigh, true);
  assert.equal(touched.prevRthLow, false);
  assert.equal(touched.prevRthClose, false);
  assert.equal(touched.prevRthMid, false);
  assert.equal(touched.prevRthPoc, false);
  assert.equal(touched.prevRthVah, true);
  assert.equal(touched.prevRthVal, false);

  // Post-09:30 high 7011 / low 6997 crosses IBH and IBL; 1.5x/2x follow the frozen IB.
  touched = evaluateRthStudyTouches({
    eth,
    ib,
    prevRth,
    range: { ...preIbRange, postIbHigh: 7011, postIbLow: 6997 },
    tickSize: TICK,
  });
  assert.equal(touched.ibHigh, true);
  assert.equal(touched.ibLow, true);
  assert.equal(touched.ibHigh15x, true);
  assert.equal(touched.ibLow15x, false);
  assert.equal(touched.ibHigh2x, false);
  assert.equal(touched.ibLow2x, false);

  // Post high 7014 / low 6990 hits 1.5x and 2x on both sides.
  touched = evaluateRthStudyTouches({
    eth,
    ib,
    prevRth,
    range: { ...preIbRange, postIbHigh: 7014, postIbLow: 6990 },
    tickSize: TICK,
  });
  assert.equal(touched.ibHigh2x, true);
  assert.equal(touched.ibLow2x, true);
  assert.equal(touched.ibLow15x, true);

  // Missing references/ranges never report hits.
  const empty = evaluateRthStudyTouches({ eth: null, ib: null, prevRth: null, range: emptyRthStudyRange() });
  assert.deepEqual(empty, emptyRthStudyTouched());
});

test('computeRthOpenRegime derives Gap Up, Gap Down, In Value and Out Value', () => {
  const prev = ref({ high: 6996, low: 6980, vah: 6994, val: 6982 });
  assert.equal(computeRthOpenRegime(6997, prev), 'gap_up');
  assert.equal(computeRthOpenRegime(6979, prev), 'gap_down');
  assert.equal(computeRthOpenRegime(6990, prev), 'in_value');
  assert.equal(computeRthOpenRegime(6982, prev), 'in_value');
  assert.equal(computeRthOpenRegime(6994, prev), 'in_value');
  assert.equal(computeRthOpenRegime(6995, prev), 'out_value');
  assert.equal(computeRthOpenRegime(6996, prev), 'out_value');
  // Gap rules still work without VAH/VAL; inside-range classification then waits.
  const noVa = ref({ high: 6996, low: 6980 });
  assert.equal(computeRthOpenRegime(7000, noVa), 'gap_up');
  assert.equal(computeRthOpenRegime(6990, noVa), null);
  assert.equal(computeRthOpenRegime(null, prev), null);
  assert.equal(computeRthOpenRegime(6990, null), null);
});

test('VolumeProfileEngine RTH study lifecycle: pre -> live/post-09:30 -> post -> next pre reset', () => {
  const wed1700 = Date.UTC(2026, 11, 16, 23, 0, 0);
  const wedRthStart = Date.UTC(2026, 11, 16, 14, 30, 0);
  const wedRthEnd = Date.UTC(2026, 11, 16, 22, 0, 0);
  const thu0800 = Date.UTC(2026, 11, 17, 14, 0, 0);
  const thu0830 = Date.UTC(2026, 11, 17, 14, 30, 0);
  const thu1600 = Date.UTC(2026, 11, 17, 22, 0, 0);
  const thu1700 = Date.UTC(2026, 11, 17, 23, 0, 0);

  let now = thu0800;
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  assert.equal(getMarketSessionContext(now).active?.kind, 'evening');

  // Previous RTH (Wednesday) for Section 2 regime/previous-RTH targets.
  engine.seedCompletedSession({
    session: {
      kind: 'rth',
      sessionDate: '2026-12-16',
      sessionKey: 'rth:2026-12-16',
      sessionStartMs: wedRthStart,
      sessionEndMs: wedRthEnd,
    },
    levels: levels([[6990, 10]]),
    buckets: [
      {
        timeSec: wedRthStart / 1000,
        levels: levels([[6990, 10]]),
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
  // Developing ETH for Thursday RTH.
  engine.seed({
    levels: levels([[7000, 2], [7005, 8], [6998, 5]]),
    buckets: [
      {
        timeSec: wed1700 / 1000,
        levels: levels([[7000, 2]]),
        open: 7000,
        high: 7001,
        low: 6999,
        close: 7000,
      },
      {
        timeSec: (wed1700 + 3600_000) / 1000,
        levels: levels([[7005, 8]]),
        open: 7000,
        high: 7006,
        low: 7000,
        close: 7005,
      },
      {
        timeSec: (thu0830 - 60_000) / 1000,
        levels: levels([[6998, 5]]),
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

  let study = engine.getRthStudy(now);
  assert.equal(study.phase, 'pre');
  assert.equal(study.rthSessionDate, '2026-12-17');
  assert.equal(study.rthStartMs, thu0830);
  assert.equal(study.regime, null);
  assert.equal(study.eth?.open, 7000);
  assert.equal(study.eth?.high, 7006);
  assert.equal(study.eth?.low, 6998);
  assert.equal(study.eth?.mid, 7002);
  assert.equal(study.eth?.poc, 7005);
  assert.notEqual(study.eth?.vah, null);
  assert.notEqual(study.eth?.val, null);
  assert.equal(study.ib, null);
  assert.equal(study.prevRth?.open, 6990);
  assert.equal(study.prevRth?.high, 6995);
  assert.equal(study.prevRth?.low, 6985);
  assert.equal(study.prevRth?.close, 6992);
  assert.equal(study.prevRth?.mid, 6990);
  assert.equal(study.prevRth?.poc, 6990);
  assert.ok(Object.values(study.touched).every((value) => value === false));
  assert.deepEqual(study.range, emptyRthStudyRange());

  // RTH opens: ETH references remain, all touch flags reset, IB still forming.
  now = thu0830;
  assert.equal(engine.advanceClock(now), true);
  engine.seed({
    levels: [],
    buckets: [],
    complete: true,
    source: 'rithmic-profile',
    coverageStartMs: thu0830,
    nowMs: now,
  });
  now = thu0830 + 5 * 60_000;
  engine.addTrade(7000, 10, now);
  now = thu0830 + 15 * 60_000;
  engine.addTrade(7004, 5, now);
  now = ctWallTimeToEpochMs(2026, 12, 17, 9, 20);
  engine.addTrade(6998, 5, now);
  study = engine.getRthStudy(now);
  assert.equal(study.phase, 'live');
  assert.equal(study.regime, 'gap_up', 'RTH open 7000 > previous RTH high 6995');
  assert.equal(study.range.rthOpen, 7000);
  assert.equal(study.range.rthHigh, 7004);
  assert.equal(study.range.rthLow, 6998);
  assert.equal(study.range.postIbHigh, null);
  assert.equal(study.range.postIbLow, null);
  assert.equal(study.ib?.high, 7004);
  assert.equal(study.ib?.low, 6998);
  assert.equal(study.ib?.mid, 7001);
  assert.equal(study.ib?.high15x, 7007);
  assert.equal(study.ib?.low15x, 6995);
  assert.equal(study.ib?.high2x, 7010);
  assert.equal(study.ib?.low2x, 6992);
  // Even at the IB low, IB-family flags are not hit until after 09:30.
  assert.equal(study.touched.ibHigh, false);
  assert.equal(study.touched.ibLow, false);
  assert.equal(study.touched.ibMid, false);
  assert.equal(study.touched.ethOpen, true);
  assert.equal(study.touched.ethMid, true);
  assert.equal(study.touched.ethHigh, false);
  assert.equal(study.touched.ethLow, true);
  assert.equal(study.touched.ethPoc, false);
  assert.equal(study.touched.prevRthHigh, true);
  assert.equal(study.touched.prevRthLow, false);
  assert.equal(study.touched.prevRthOpen, false);

  // 09:35 print at 7006: post-09:30 high crosses IBH, not IBL/IB Mid/1.5x high.
  now = ctWallTimeToEpochMs(2026, 12, 17, 9, 35);
  engine.addTrade(7006, 5, now);
  study = engine.getRthStudy(now);
  assert.equal(study.range.postIbHigh, 7006);
  assert.equal(study.range.postIbLow, 7006);
  assert.equal(study.touched.ibHigh, true);
  assert.equal(study.touched.ibLow, false);
  assert.equal(study.touched.ibMid, false);
  assert.equal(study.touched.ibHigh15x, false);
  assert.equal(study.touched.ibHigh2x, false);

  // 09:50 print at 7010 crosses 1.5xIBH and 2xIBH; IB levels themselves are frozen.
  now = ctWallTimeToEpochMs(2026, 12, 17, 9, 50);
  engine.addTrade(7010, 5, now);
  study = engine.getRthStudy(now);
  assert.equal(study.ib?.high, 7004);
  assert.equal(study.ib?.low, 6998);
  assert.equal(study.range.rthHigh, 7010);
  assert.equal(study.touched.ibHigh15x, true);
  assert.equal(study.touched.ibHigh2x, true);
  assert.equal(study.touched.ethHigh, true);

  // 10:00 print at 6996 crosses IBL but not 1.5xIBL (6995) or 2xIBL (6992).
  now = ctWallTimeToEpochMs(2026, 12, 17, 10, 0);
  engine.addTrade(6996, 5, now);
  study = engine.getRthStudy(now);
  assert.equal(study.range.postIbLow, 6996);
  assert.equal(study.touched.ibLow, true);
  assert.equal(study.touched.ibLow15x, false);
  assert.equal(study.touched.ibLow2x, false);

  // 16:00: final flags/regime persist in the post phase.
  now = thu1600;
  assert.equal(engine.advanceClock(now), true);
  study = engine.getRthStudy(now);
  assert.equal(study.phase, 'post');
  assert.equal(study.rthSessionDate, '2026-12-17');
  assert.equal(study.regime, 'gap_up');
  assert.equal(study.touched.ibHigh, true);
  assert.equal(study.touched.ibLow, true);
  assert.equal(study.touched.ibHigh2x, true);
  assert.equal(study.touched.ibLow2x, false);
  assert.equal(study.range.rthHigh, 7010);
  assert.equal(study.range.rthLow, 6996);

  // 17:00: new ETH cycle resets touches/regime for Friday; Thursday becomes previous RTH.
  now = thu1700;
  assert.equal(engine.advanceClock(now), true);
  study = engine.getRthStudy(now);
  assert.equal(study.phase, 'pre');
  assert.equal(study.rthSessionDate, '2026-12-18');
  assert.equal(study.eth, null);
  assert.equal(study.ib, null);
  assert.equal(study.regime, null);
  assert.equal(study.prevRth?.open, 7000);
  assert.equal(study.prevRth?.high, 7010);
  assert.equal(study.prevRth?.low, 6996);
  assert.equal(study.prevRth?.close, 6996);
  assert.equal(study.prevRth?.mid, 7003);
  assert.ok(Object.values(study.touched).every((value) => value === false));
  assert.deepEqual(study.range, emptyRthStudyRange());
});
