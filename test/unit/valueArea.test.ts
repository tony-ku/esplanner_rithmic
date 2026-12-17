import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VolumeProfileEngine,
  calculateValueArea,
  ctWallTimeToEpochMs,
  getNextRthBoundary,
  getRthSession,
} from '../../src/domain/valueArea.js';

const TICK = 0.25;
function tickFor(price: number): number {
  return Math.round(price / TICK);
}
function levelsFromPrices(entries: Array<[number, number]>): Map<number, number> {
  const map = new Map<number, number>();
  for (const [price, volume] of entries) map.set(tickFor(price), volume);
  return map;
}

// Thursday 2026-12-17 (CST, UTC-6): 08:30 CT = 14:30 UTC, 16:00 CT = 22:00 UTC.
const THU_0830 = Date.UTC(2026, 11, 17, 14, 30, 0);
const THU_1600 = Date.UTC(2026, 11, 17, 22, 0, 0);
const THU_1000 = Date.UTC(2026, 11, 17, 16, 0, 0);
const THU_0815 = Date.UTC(2026, 11, 17, 14, 15, 0);

test('getRthSession resolves 08:30-16:00 CT, premarket freeze, weekends and next reset', () => {
  const beforeOpen = getRthSession(THU_0830 - 60_000);
  assert.equal(beforeOpen.sessionDate, '2026-12-16');
  assert.equal(beforeOpen.phase, 'frozen');
  assert.equal(beforeOpen.sessionStartMs, Date.UTC(2026, 11, 16, 14, 30, 0));
  assert.equal(beforeOpen.sessionEndMs, Date.UTC(2026, 11, 16, 22, 0, 0));
  assert.equal(beforeOpen.nextResetMs, THU_0830);

  const open = getRthSession(THU_0830);
  assert.equal(open.sessionDate, '2026-12-17');
  assert.equal(open.phase, 'accumulating');
  assert.equal(open.sessionStartMs, THU_0830);
  assert.equal(open.sessionEndMs, THU_1600);
  assert.equal(open.nextResetMs, Date.UTC(2026, 11, 18, 14, 30, 0));
  assert.equal(getNextRthBoundary(THU_0830), THU_1600);

  const atClose = getRthSession(THU_1600);
  assert.equal(atClose.sessionDate, '2026-12-17');
  assert.equal(atClose.phase, 'frozen');
  assert.equal(getNextRthBoundary(THU_1600), Date.UTC(2026, 11, 18, 14, 30, 0));

  // Friday after 16:00 CT -> stays frozen through weekend, resets Monday 08:30 CT.
  const fridayEvening = Date.UTC(2026, 11, 18, 23, 0, 0);
  const saturday = Date.UTC(2026, 11, 19, 16, 0, 0);
  const mondayEarly = Date.UTC(2026, 11, 21, 9, 0, 0);
  const mondayOpen = Date.UTC(2026, 11, 21, 14, 30, 0);
  const mondayReset = Date.UTC(2026, 11, 21, 14, 30, 0);
  for (const ts of [fridayEvening, saturday, mondayEarly]) {
    const s = getRthSession(ts);
    assert.equal(s.sessionDate, '2026-12-18');
    assert.equal(s.phase, 'frozen');
    assert.equal(s.nextResetMs, mondayReset);
  }
  const monday = getRthSession(mondayOpen);
  assert.equal(monday.sessionDate, '2026-12-21');
  assert.equal(monday.phase, 'accumulating');
  assert.equal(monday.sessionStartMs, mondayOpen);

  // DST: Wednesday 2026-07-15 08:30 CDT = 13:30 UTC, 16:00 CDT = 21:00 UTC.
  const summerOpen = Date.UTC(2026, 6, 15, 13, 30, 0);
  const summer = getRthSession(summerOpen);
  assert.equal(summer.sessionDate, '2026-07-15');
  assert.equal(summer.phase, 'accumulating');
  assert.equal(summer.sessionStartMs, summerOpen);
  assert.equal(summer.sessionEndMs, Date.UTC(2026, 6, 15, 21, 0, 0));
  assert.equal(
    ctWallTimeToEpochMs(2026, 12, 17, 8, 30),
    THU_0830,
  );
});

test('calculateValueArea handles single price, POC tie-break, 70% expansion and zero-volume gaps', () => {
  const single = calculateValueArea(levelsFromPrices([[100, 10]]), TICK);
  assert.deepEqual(single, { vpoc: 100, vah: 100, val: 100, vwapPrice: 100 });

  // Distribution: POC=101 (20). Target=37.1. Down pair 100.75+100.5=15 beats up 101.25+101.5=12.
  // Next up pair 101.25+101.5=12 beats down 100.25+100=3 -> VAH=101.5, VAL=100.5.
  const dist = calculateValueArea(
    levelsFromPrices([
      [100, 1],
      [100.25, 2],
      [100.5, 5],
      [100.75, 10],
      [101, 20],
      [101.25, 8],
      [101.5, 4],
      [101.75, 2],
      [102, 1],
    ]),
    TICK,
  );
  assert.equal(dist?.vpoc, 101);
  assert.equal(dist?.vah, 101.5);
  assert.equal(dist?.val, 100.5);

  // Symmetric tie: two-level sums and adjacent volumes tie -> upper side expands.
  const tie = calculateValueArea(
    levelsFromPrices([
      [100, 1],
      [100.25, 2],
      [100.5, 5],
      [100.75, 2],
      [101, 1],
    ]),
    TICK,
  );
  assert.equal(tie?.vpoc, 100.5);
  assert.equal(tie?.vah, 101);
  assert.equal(tie?.val, 100.5);

  // POC tie-break: 100 and 101 both have 10; extra volume at 100.75 lifts VWAP nearer 101.
  const pocTie = calculateValueArea(
    levelsFromPrices([
      [100, 10],
      [100.75, 5],
      [101, 10],
    ]),
    TICK,
  );
  assert.equal(pocTie?.vpoc, 101);

  // Exact equal distance to VWAP -> lower price wins.
  const pocTieLower = calculateValueArea(
    levelsFromPrices([
      [100, 10],
      [100.25, 1],
      [101, 10],
    ]),
    TICK,
  );
  assert.equal(pocTieLower?.vpoc, 100);

  // Sparse profile with zero-volume ticks: expansion steps over gaps and includes grid ticks.
  const sparse = calculateValueArea(
    levelsFromPrices([
      [100, 5],
      [100.5, 2],
      [100.75, 1],
      [101, 1],
    ]),
    TICK,
  );
  assert.equal(sparse?.vpoc, 100);
  assert.equal(sparse?.vah, 100.5);
  assert.equal(sparse?.val, 100);

  const largeGap = calculateValueArea(
    levelsFromPrices([
      [100, 5],
      [101, 4],
      [102, 3],
    ]),
    TICK,
  );
  assert.equal(largeGap?.vpoc, 100);
  assert.equal(largeGap?.vah, 101);
  assert.equal(largeGap?.val, 100);

  assert.equal(calculateValueArea(new Map(), TICK), null);
});

test('engine accumulates live RTH trades dynamically and ignores off-session ticks', () => {
  let now = THU_1000;
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  assert.equal(engine.getSnapshot().phase, 'empty');
  assert.equal(engine.getSnapshot().vpoc, null);

  // Float artifacts merge on the same tick.
  engine.addTrade(7000.25, 2, THU_1000 + 1000);
  engine.addTrade(7000.250000001, 3, THU_1000 + 2000);
  engine.addTrade(7000.5, 4, THU_1000 + 3000);
  engine.addTrade(7000.75, 1, THU_1000 + 4000);
  let snapshot = engine.getSnapshot();
  assert.equal(snapshot.vpoc, 7000.25);
  assert.equal(snapshot.vah, 7000.75);
  assert.equal(snapshot.val, 7000.25);
  assert.equal(snapshot.totalVolume, 10);
  assert.equal(snapshot.phase, 'accumulating');
  assert.equal(snapshot.complete, false);
  assert.equal(snapshot.source, 'live');
  assert.equal(snapshot.sessionDate, '2026-12-17');
  assert.deepEqual(engine.getLevels(), [
    { price: 7000.25, volume: 5 },
    { price: 7000.5, volume: 4 },
    { price: 7000.75, volume: 1 },
  ]);

  // Off-tick price is normalized to the tick grid.
  engine.addTrade(7001.01, 2, THU_1000 + 5000);
  assert.equal(engine.getLevels().some((level) => level.price === 7001), true);

  // Trade timestamp before the session open is ignored.
  const beforeCount = engine.getLevels().length;
  const beforeTotal = engine.getTotalVolume();
  const r = engine.addTrade(7100, 99, THU_0830 - 1000);
  assert.equal(r.added, false);
  assert.equal(engine.getTotalVolume(), beforeTotal);
  assert.equal(engine.getLevels().length, beforeCount);

  // After 16:00 the current session freezes; even an in-window timestamp is ignored live.
  now = THU_1600;
  const frozen = engine.addTrade(7050, 50, THU_1600 - 1000);
  assert.equal(frozen.added, false);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.phase, 'frozen');
  assert.equal(snapshot.vpoc, 7000.25);
  assert.equal(snapshot.totalVolume, beforeTotal);
});

test('engine seeds frozen sessions, auto-resets on the next 08:30 trade, and clears on timer advance', () => {
  let now = THU_0815; // Premarket Thursday -> Wednesday RTH frozen session.
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  const session = getRthSession(now);
  assert.equal(session.sessionDate, '2026-12-16');
  assert.equal(session.phase, 'frozen');

  engine.seed({
    levels: [
      { price: 7000, volume: 10 },
      { price: 7001, volume: 25 },
      { price: 7002, volume: 5 },
    ],
    nowMs: now,
    session,
    complete: true,
    source: 'rithmic-profile',
    coverageStartMs: session.sessionStartMs,
  });
  let snapshot = engine.getSnapshot();
  assert.equal(snapshot.phase, 'frozen');
  assert.equal(snapshot.vpoc, 7001);
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.source, 'rithmic-profile');
  assert.equal(snapshot.coverageStartMs, session.sessionStartMs);

  // Premarket live print does not alter the frozen RTH profile.
  now = THU_0815 + 1000;
  assert.equal(engine.addTrade(7050, 100, now).added, false);
  assert.equal(engine.getSnapshot().totalVolume, 40);

  // At 08:30 a reset clears everything, even before any trade.
  now = THU_0830;
  assert.equal(engine.advanceClock(now), true);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.phase, 'empty');
  assert.equal(snapshot.vpoc, null);
  assert.equal(snapshot.totalVolume, 0);
  assert.equal(snapshot.sessionDate, '2026-12-17');

  // First trade of the new session starts a fresh profile.
  const added = engine.addTrade(7010, 3, THU_0830 + 500);
  assert.equal(added.added, true);
  assert.equal(added.sessionChanged, false);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.vpoc, 7010);
  assert.equal(snapshot.vah, 7010);
  assert.equal(snapshot.val, 7010);
  assert.equal(snapshot.phase, 'accumulating');
  assert.equal(snapshot.totalVolume, 3);

  // If the 08:30 timer is late, the first new-session trade auto-resets via addTrade.
  now = THU_0830 + 60_000;
  engine.addTrade(7005, 2, now);
  now = Date.UTC(2026, 11, 18, 14, 30, 1); // Friday 08:30:01 CT, no timer call yet.
  const auto = engine.addTrade(7020, 4, now);
  assert.equal(auto.added, true);
  assert.equal(auto.sessionChanged, true);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.sessionDate, '2026-12-18');
  assert.equal(snapshot.vpoc, 7020);
  assert.equal(snapshot.totalVolume, 4);
});

test('engine keeps Friday frozen through the weekend and resets Monday 08:30', () => {
  let now = Date.UTC(2026, 11, 18, 21, 0, 0); // Friday 15:00 CT
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  engine.seed({
    levels: [
      { price: 7000, volume: 10 },
      { price: 7001, volume: 20 },
    ],
    nowMs: now,
    complete: true,
    source: 'rithmic-profile',
  });
  assert.equal(engine.getSnapshot().sessionDate, '2026-12-18');

  now = Date.UTC(2026, 11, 18, 23, 0, 0); // Friday 17:00 CT frozen
  assert.equal(engine.advanceClock(now), true);
  assert.equal(engine.getSnapshot().phase, 'frozen');
  assert.equal(engine.getSnapshot().vpoc, 7001);

  now = Date.UTC(2026, 11, 19, 16, 0, 0); // Saturday
  assert.equal(engine.advanceClock(now), false);
  assert.equal(engine.getSnapshot().vpoc, 7001);

  now = Date.UTC(2026, 11, 21, 14, 29, 0); // Monday premarket
  assert.equal(engine.advanceClock(now), false);
  assert.equal(engine.getSnapshot().vpoc, 7001);
  assert.equal(engine.getSnapshot().phase, 'frozen');

  now = Date.UTC(2026, 11, 21, 14, 30, 0); // Monday 08:30 CT
  assert.equal(engine.advanceClock(now), true);
  const snapshot = engine.getSnapshot();
  assert.equal(snapshot.sessionDate, '2026-12-21');
  assert.equal(snapshot.phase, 'empty');
  assert.equal(snapshot.vpoc, null);
});

test('engine tracks developing VPOC step transitions from live trades and clears on reset', () => {
  let now = THU_1000;
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  engine.addTrade(7000, 5, THU_1000 + 1000);
  engine.addTrade(7000.25, 3, THU_1000 + 2000); // VPOC still 7000
  assert.deepEqual(engine.getSnapshot().vpocHistory, [{ timeMs: THU_1000 + 1000, price: 7000 }]);

  engine.addTrade(7000.25, 5, THU_1000 + 3000); // 7000.25 -> 8 > 5
  engine.addTrade(7000, 1, THU_1000 + 4000); // 7000 -> 6, still below 8
  assert.deepEqual(engine.getSnapshot().vpocHistory, [
    { timeMs: THU_1000 + 1000, price: 7000 },
    { timeMs: THU_1000 + 3000, price: 7000.25 },
  ]);

  engine.addTrade(7000, 10, THU_1000 + 5000); // 7000 -> 16 > 8, steps back down
  const history = engine.getSnapshot().vpocHistory;
  assert.deepEqual(history, [
    { timeMs: THU_1000 + 1000, price: 7000 },
    { timeMs: THU_1000 + 3000, price: 7000.25 },
    { timeMs: THU_1000 + 5000, price: 7000 },
  ]);

  // Snapshot copies do not expose the engine's internal history array.
  history.push({ timeMs: 1, price: 1 });
  assert.equal(engine.getSnapshot().vpocHistory.length, 3);

  // New session reset clears the developing path; first trade starts a fresh step.
  now = Date.UTC(2026, 11, 18, 14, 30, 0); // Friday 08:30 CT
  assert.equal(engine.advanceClock(now), true);
  assert.deepEqual(engine.getSnapshot().vpocHistory, []);
  engine.addTrade(7020, 1, now + 500);
  assert.deepEqual(engine.getSnapshot().vpocHistory, [{ timeMs: now + 500, price: 7020 }]);
});

test('engine reconstructs developing VPOC from chronological seed buckets', () => {
  const now = THU_1000;
  const session = getRthSession(now);
  const startSec = Math.floor(THU_0830 / 1000);
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  engine.seed({
    session,
    nowMs: now,
    complete: true,
    source: 'rithmic-profile',
    levels: [
      { price: 7000, volume: 12 },
      { price: 7000.25, volume: 5 },
      { price: 7001, volume: 9 },
    ],
    buckets: [
      { timeSec: startSec, levels: [{ price: 7000, volume: 5 }, { price: 7001, volume: 1 }] },
      { timeSec: startSec + 60, levels: [{ price: 7001, volume: 8 }] },
      { timeSec: startSec + 120, levels: [{ price: 7000.25, volume: 5 }] },
      { timeSec: startSec + 180, levels: [{ price: 7000, volume: 7 }] },
      { timeSec: startSec + 240, levels: [{ price: 7001, volume: 0 }] },
      // Out-of-session buckets are ignored.
      { timeSec: startSec - 60, levels: [{ price: 7999, volume: 100 }] },
      { timeSec: Math.floor(THU_1600 / 1000), levels: [{ price: 7999, volume: 100 }] },
    ],
  });
  const snapshot = engine.getSnapshot();
  assert.equal(snapshot.vpoc, 7000);
  assert.deepEqual(snapshot.vpocHistory, [
    { timeMs: startSec * 1000, price: 7000 },
    { timeMs: (startSec + 60) * 1000, price: 7001 },
    { timeMs: (startSec + 180) * 1000, price: 7000 },
  ]);

  // A seed with no buckets still yields one fallback point at the session close.
  const frozenNow = THU_0815;
  const frozen = new VolumeProfileEngine({ tickSize: TICK, now: () => frozenNow });
  const frozenSession = getRthSession(frozenNow);
  frozen.seed({
    session: frozenSession,
    nowMs: frozenNow,
    complete: true,
    source: 'rithmic-profile',
    levels: [{ price: 7001, volume: 20 }],
  });
  assert.deepEqual(frozen.getSnapshot().vpocHistory, [
    { timeMs: frozenSession.sessionEndMs - 1000, price: 7001 },
  ]);
});

test('seed replaces previous levels, sums duplicate prices, and ignores invalid rows', () => {
  const now = THU_1000;
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  engine.addTrade(7000, 5, now);
  engine.seed({
    levels: [
      { price: 7000.25, volume: 3 },
      { price: 7000.25000001, volume: 2 },
      { price: 7001, volume: -5 },
      { price: Number.NaN, volume: 10 },
      { price: 7001.25, volume: 4 },
    ],
    nowMs: now,
    complete: true,
    source: 'rithmic-ticks',
    coverageStartMs: THU_0830,
  });
  const snapshot = engine.getSnapshot();
  assert.equal(snapshot.totalVolume, 9);
  assert.equal(snapshot.vpoc, 7000.25);
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.source, 'rithmic-ticks');
  assert.equal(snapshot.coverageStartMs, THU_0830);
  assert.deepEqual(engine.getLevels(), [
    { price: 7000.25, volume: 5 },
    { price: 7001.25, volume: 4 },
  ]);
});
