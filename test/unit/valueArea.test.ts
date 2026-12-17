import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VolumeProfileEngine,
  calculateValueArea,
  ctWallTimeToEpochMs,
  getMarketSessionContext,
  listProfileSessionsBetween,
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

// Thursday 2026-12-17 (CST, UTC-6): 08:30 CT = 14:30 UTC, 16:00 CT = 22:00 UTC, 17:00 CT = 23:00 UTC.
const THU_0815 = Date.UTC(2026, 11, 17, 14, 15, 0);
const THU_0830 = Date.UTC(2026, 11, 17, 14, 30, 0);
const THU_1000 = Date.UTC(2026, 11, 17, 16, 0, 0);
const THU_1600 = Date.UTC(2026, 11, 17, 22, 0, 0);
const THU_1700 = Date.UTC(2026, 11, 17, 23, 0, 0);

test('getMarketSessionContext resolves RTH 08:30-16:00, evening 17:00-08:30, breaks and weekends', () => {
  const thuOpen = getMarketSessionContext(THU_0830);
  assert.equal(thuOpen.active?.kind, 'rth');
  assert.equal(thuOpen.active?.sessionDate, '2026-12-17');
  assert.equal(thuOpen.active?.sessionStartMs, THU_0830);
  assert.equal(thuOpen.active?.sessionEndMs, THU_1600);
  assert.equal(thuOpen.previous?.kind, 'evening');
  assert.equal(thuOpen.previous?.sessionDate, '2026-12-16');
  assert.equal(thuOpen.previous?.sessionStartMs, Date.UTC(2026, 11, 16, 23, 0, 0));
  assert.equal(thuOpen.previous?.sessionEndMs, THU_0830);
  assert.equal(thuOpen.nextBoundaryMs, THU_1600);

  // Thursday 08:29 still belongs to Wednesday's evening session.
  const preOpen = getMarketSessionContext(THU_0830 - 60_000);
  assert.equal(preOpen.active?.kind, 'evening');
  assert.equal(preOpen.active?.sessionDate, '2026-12-16');
  assert.equal(preOpen.active?.sessionEndMs, THU_0830);
  assert.equal(preOpen.previous?.kind, 'rth');
  assert.equal(preOpen.previous?.sessionDate, '2026-12-16');
  assert.equal(preOpen.nextBoundaryMs, THU_0830);

  // Thursday 16:00 closes RTH; 17:00 starts the evening session.
  const atClose = getMarketSessionContext(THU_1600);
  assert.equal(atClose.active, null);
  assert.equal(atClose.previous?.kind, 'rth');
  assert.equal(atClose.previous?.sessionDate, '2026-12-17');
  assert.equal(atClose.nextBoundaryMs, THU_1700);

  const evening = getMarketSessionContext(THU_1700);
  assert.equal(evening.active?.kind, 'evening');
  assert.equal(evening.active?.sessionDate, '2026-12-17');
  assert.equal(evening.active?.sessionStartMs, THU_1700);
  assert.equal(evening.active?.sessionEndMs, Date.UTC(2026, 11, 18, 14, 30, 0));
  assert.equal(evening.previous?.kind, 'rth');
  assert.equal(evening.previous?.sessionDate, '2026-12-17');
  assert.equal(evening.nextBoundaryMs, Date.UTC(2026, 11, 18, 14, 30, 0));

  // Friday RTH, then weekend closed until Sunday 17:00 CT.
  const friOpen = getMarketSessionContext(Date.UTC(2026, 11, 18, 14, 30, 0));
  assert.equal(friOpen.active?.kind, 'rth');
  assert.equal(friOpen.previous?.kind, 'evening');
  assert.equal(friOpen.previous?.sessionDate, '2026-12-17');
  const friClose = getMarketSessionContext(Date.UTC(2026, 11, 18, 22, 0, 0));
  assert.equal(friClose.active, null);
  assert.equal(friClose.previous?.kind, 'rth');
  assert.equal(friClose.previous?.sessionDate, '2026-12-18');
  assert.equal(friClose.nextBoundaryMs, Date.UTC(2026, 11, 20, 23, 0, 0));

  const saturday = getMarketSessionContext(Date.UTC(2026, 11, 19, 18, 0, 0));
  assert.equal(saturday.active, null);
  assert.equal(saturday.previous?.kind, 'rth');
  assert.equal(saturday.previous?.sessionDate, '2026-12-18');
  assert.equal(saturday.nextBoundaryMs, Date.UTC(2026, 11, 20, 23, 0, 0));

  const sunBefore = getMarketSessionContext(Date.UTC(2026, 11, 20, 22, 0, 0)); // Sun 16:00 CT
  assert.equal(sunBefore.active, null);
  assert.equal(sunBefore.previous?.sessionDate, '2026-12-18');
  assert.equal(sunBefore.nextBoundaryMs, Date.UTC(2026, 11, 20, 23, 0, 0));

  const sundayEvening = getMarketSessionContext(Date.UTC(2026, 11, 20, 23, 0, 0));
  assert.equal(sundayEvening.active?.kind, 'evening');
  assert.equal(sundayEvening.active?.sessionDate, '2026-12-20');
  assert.equal(sundayEvening.active?.sessionEndMs, Date.UTC(2026, 11, 21, 14, 30, 0));
  assert.equal(sundayEvening.previous?.kind, 'rth');
  assert.equal(sundayEvening.previous?.sessionDate, '2026-12-18');
  assert.equal(sundayEvening.nextBoundaryMs, Date.UTC(2026, 11, 21, 14, 30, 0));

  const mondayOpen = getMarketSessionContext(Date.UTC(2026, 11, 21, 14, 30, 0));
  assert.equal(mondayOpen.active?.kind, 'rth');
  assert.equal(mondayOpen.active?.sessionDate, '2026-12-21');
  assert.equal(mondayOpen.previous?.kind, 'evening');
  assert.equal(mondayOpen.previous?.sessionDate, '2026-12-20');

  // DST: Wed 2026-07-15 CDT (UTC-5): RTH 13:30-21:00 UTC; evening 22:00-13:30 UTC.
  const summer = getMarketSessionContext(Date.UTC(2026, 6, 15, 13, 30, 0));
  assert.equal(summer.active?.kind, 'rth');
  assert.equal(summer.active?.sessionStartMs, Date.UTC(2026, 6, 15, 13, 30, 0));
  assert.equal(summer.active?.sessionEndMs, Date.UTC(2026, 6, 15, 21, 0, 0));
  const summerEvening = getMarketSessionContext(Date.UTC(2026, 6, 15, 22, 0, 0));
  assert.equal(summerEvening.active?.kind, 'evening');
  assert.equal(summerEvening.active?.sessionEndMs, Date.UTC(2026, 6, 16, 13, 30, 0));
  assert.equal(ctWallTimeToEpochMs(2026, 12, 17, 8, 30), THU_0830);
});

test('listProfileSessionsBetween enumerates chronological RTH/evening sessions in a history window', () => {
  const from = Date.UTC(2026, 11, 16, 14, 0, 0); // Wed 08:00 CT
  const to = Date.UTC(2026, 11, 17, 15, 0, 0); // Thu 09:00 CT
  const sessions = listProfileSessionsBetween(from, to);
  assert.deepEqual(
    sessions.map((s) => `${s.kind}:${s.sessionDate}`),
    [
      'evening:2026-12-15',
      'rth:2026-12-16',
      'evening:2026-12-16',
      'rth:2026-12-17',
    ],
  );
  assert.equal(sessions[0].sessionStartMs, Date.UTC(2026, 11, 15, 23, 0, 0));
  assert.equal(sessions[0].sessionEndMs, Date.UTC(2026, 11, 16, 14, 30, 0));
  assert.equal(sessions[1].sessionStartMs, Date.UTC(2026, 11, 16, 14, 30, 0));
  assert.equal(sessions[2].sessionStartMs, Date.UTC(2026, 11, 16, 23, 0, 0));
  assert.equal(sessions[2].sessionEndMs, Date.UTC(2026, 11, 17, 14, 30, 0));

  // Weekend window: Friday RTH -> next session Sunday evening (no Friday evening).
  const weekend = listProfileSessionsBetween(
    Date.UTC(2026, 11, 18, 22, 30, 0), // Friday 16:30 CT
    Date.UTC(2026, 11, 20, 23, 30, 0), // Sunday 17:30 CT
  );
  assert.deepEqual(
    weekend.map((s) => `${s.kind}:${s.sessionDate}`),
    ['evening:2026-12-20'],
  );
  assert.deepEqual(listProfileSessionsBetween(to, from), []);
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

test('engine accumulates active RTH trades, archives on 16:00, and starts evening fresh at 17:00', () => {
  let now = THU_1000;
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  assert.equal(engine.getSnapshot().phase, 'empty');
  assert.equal(engine.getSnapshot().sessionKind, 'rth');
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
  assert.equal(snapshot.sessionKind, 'rth');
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

  // At 16:00 RTH closes: active profile clears and final levels become previous.
  now = THU_1600;
  const closed = engine.addTrade(7050, 50, THU_1600 - 1000);
  assert.equal(closed.added, false);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.phase, 'between');
  assert.equal(snapshot.vpoc, null);
  assert.equal(snapshot.totalVolume, 0);
  const previous = engine.getPreviousValueArea();
  assert.equal(previous?.sessionKind, 'rth');
  assert.equal(previous?.sessionDate, '2026-12-17');
  assert.equal(previous?.vpoc, 7000.25);
  assert.equal(previous?.vah, 7000.75);
  assert.equal(previous?.val, 7000.25);
  assert.equal(previous?.totalVolume, beforeTotal);

  // At 17:00 evening starts fresh; previous RTH remains displayed.
  now = THU_1700;
  assert.equal(engine.advanceClock(now), true);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.phase, 'empty');
  assert.equal(snapshot.sessionKind, 'evening');
  assert.equal(snapshot.sessionDate, '2026-12-17');
  assert.equal(snapshot.vpoc, null);
  assert.equal(engine.getPreviousValueArea()?.sessionKind, 'rth');
  assert.equal(engine.getPreviousValueArea()?.sessionDate, '2026-12-17');

  const eveningTrade = engine.addTrade(7005, 2, THU_1700 + 1000);
  assert.equal(eveningTrade.added, true);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.phase, 'accumulating');
  assert.equal(snapshot.vpoc, 7005);
  assert.equal(snapshot.sessionKind, 'evening');

  // Evening session spans midnight; Friday early still belongs to Thursday evening.
  now = Date.UTC(2026, 11, 18, 8, 0, 0); // Friday 02:00 CT
  const overnight = engine.addTrade(7006, 5, now);
  assert.equal(overnight.added, true);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.sessionKind, 'evening');
  assert.equal(snapshot.sessionDate, '2026-12-17');
  assert.equal(snapshot.vpoc, 7006);
});

test('engine seeds active and previous sessions, resets at 08:30 and archives the evening profile', () => {
  let now = THU_0815; // Thursday pre-open: Wednesday evening session active.
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => now });
  const context = getMarketSessionContext(now);
  assert.equal(context.active?.kind, 'evening');
  assert.equal(context.active?.sessionDate, '2026-12-16');
  assert.equal(context.previous?.kind, 'rth');
  assert.equal(context.previous?.sessionDate, '2026-12-16');

  engine.seed({
    levels: [
      { price: 7000, volume: 10 },
      { price: 7001, volume: 25 },
      { price: 7002, volume: 5 },
    ],
    nowMs: now,
    complete: true,
    source: 'rithmic-profile',
    coverageStartMs: context.active!.sessionStartMs,
  });
  engine.seedPrevious({
    levels: [
      { price: 7040, volume: 10 },
      { price: 7050, volume: 30 },
    ],
    session: context.previous!,
    complete: true,
    source: 'rithmic-profile',
    nowMs: now,
  });
  let snapshot = engine.getSnapshot();
  assert.equal(snapshot.phase, 'accumulating');
  assert.equal(snapshot.sessionKind, 'evening');
  assert.equal(snapshot.sessionDate, '2026-12-16');
  assert.equal(snapshot.vpoc, 7001);
  assert.equal(snapshot.coverageStartMs, context.active!.sessionStartMs);
  let previous = engine.getPreviousValueArea();
  assert.equal(previous?.sessionKind, 'rth');
  assert.equal(previous?.sessionDate, '2026-12-16');
  assert.equal(previous?.vpoc, 7050);
  assert.equal(previous?.vah, 7050);
  assert.equal(previous?.val, 7050);
  assert.equal(previous?.totalVolume, 40);

  // Both seeded sessions are exposed for per-session chart overlays.
  let profiles = engine.getSessionProfiles();
  assert.equal(profiles.length, 2);
  assert.equal(profiles[0].sessionKind, 'rth');
  assert.equal(profiles[0].previous, true);
  assert.equal(profiles[0].active, false);
  assert.equal(profiles[0].levels.length, 2);
  assert.equal(profiles[0].vpoc, 7050);
  assert.equal(profiles[1].sessionKind, 'evening');
  assert.equal(profiles[1].active, true);
  assert.equal(profiles[1].previous, false);
  assert.equal(profiles[1].levels.length, 3);

  // Live print before 08:30 still belongs to the evening session.
  now = THU_0815 + 1000;
  assert.equal(engine.addTrade(7003, 30, now).added, true);
  assert.equal(engine.getSnapshot().vpoc, 7003);

  // At 08:30 the evening profile becomes previous; current RTH resets empty even without a trade.
  now = THU_0830;
  assert.equal(engine.advanceClock(now), true);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.phase, 'empty');
  assert.equal(snapshot.sessionKind, 'rth');
  assert.equal(snapshot.sessionDate, '2026-12-17');
  assert.equal(snapshot.vpoc, null);
  assert.equal(snapshot.totalVolume, 0);
  previous = engine.getPreviousValueArea();
  assert.equal(previous?.sessionKind, 'evening');
  assert.equal(previous?.sessionDate, '2026-12-16');
  assert.equal(previous?.vpoc, 7003);
  assert.equal(previous?.totalVolume, 70);

  // Archived evening keeps its histogram levels and developing VPOC path; active RTH empty yet.
  profiles = engine.getSessionProfiles();
  assert.equal(profiles.length, 2);
  assert.equal(profiles[1].sessionKind, 'evening');
  assert.equal(profiles[1].previous, true);
  assert.equal(profiles[1].active, false);
  assert.equal(profiles[1].vpoc, 7003);
  assert.equal(profiles[1].levels.length, 4);

  // First RTH trade starts a fresh profile.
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

test('engine archives Friday RTH at 16:00 and keeps previous through the weekend until Sunday evening', () => {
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
  assert.equal(engine.getSnapshot().sessionKind, 'rth');

  now = Date.UTC(2026, 11, 18, 22, 0, 0); // Friday 16:00 CT
  assert.equal(engine.advanceClock(now), true);
  assert.equal(engine.getSnapshot().phase, 'between');
  assert.equal(engine.getSnapshot().vpoc, null);
  let previous = engine.getPreviousValueArea();
  assert.equal(previous?.sessionKind, 'rth');
  assert.equal(previous?.sessionDate, '2026-12-18');
  assert.equal(previous?.vpoc, 7001);
  assert.equal(previous?.vah, 7001);
  assert.equal(previous?.val, 7000);

  now = Date.UTC(2026, 11, 18, 23, 0, 0); // Friday 17:00 CT: no Friday evening session
  assert.equal(engine.advanceClock(now), false);
  assert.equal(engine.getSnapshot().phase, 'between');

  now = Date.UTC(2026, 11, 19, 16, 0, 0); // Saturday
  assert.equal(engine.advanceClock(now), false);
  assert.equal(engine.getPreviousValueArea()?.vpoc, 7001);

  now = Date.UTC(2026, 11, 20, 22, 59, 0); // Sunday 16:59 CT
  assert.equal(engine.advanceClock(now), false);
  assert.equal(engine.getPreviousValueArea()?.vpoc, 7001);

  now = Date.UTC(2026, 11, 20, 23, 0, 0); // Sunday 17:00 CT
  assert.equal(engine.advanceClock(now), true);
  let snapshot = engine.getSnapshot();
  assert.equal(snapshot.phase, 'empty');
  assert.equal(snapshot.sessionKind, 'evening');
  assert.equal(snapshot.sessionDate, '2026-12-20');
  assert.equal(snapshot.vpoc, null);
  assert.equal(engine.getPreviousValueArea()?.sessionDate, '2026-12-18');

  now = Date.UTC(2026, 11, 20, 23, 5, 0); // Sunday 17:05 CT
  assert.equal(engine.addTrade(7020, 4, now).added, true);
  assert.equal(engine.getSnapshot().vpoc, 7020);
  assert.equal(engine.getPreviousValueArea()?.sessionDate, '2026-12-18');

  now = Date.UTC(2026, 11, 21, 14, 30, 0); // Monday 08:30 CT
  assert.equal(engine.advanceClock(now), true);
  snapshot = engine.getSnapshot();
  assert.equal(snapshot.sessionKind, 'rth');
  assert.equal(snapshot.sessionDate, '2026-12-21');
  assert.equal(snapshot.phase, 'empty');
  previous = engine.getPreviousValueArea();
  assert.equal(previous?.sessionKind, 'evening');
  assert.equal(previous?.sessionDate, '2026-12-20');
  assert.equal(previous?.vpoc, 7020);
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

  // Session end clears the developing path; new evening starts a fresh step.
  now = THU_1600;
  assert.equal(engine.advanceClock(now), true);
  assert.deepEqual(engine.getSnapshot().vpocHistory, []);
  now = THU_1700;
  assert.equal(engine.advanceClock(now), true);
  engine.addTrade(7020, 1, now + 500);
  assert.deepEqual(engine.getSnapshot().vpocHistory, [{ timeMs: now + 500, price: 7020 }]);
});

test('engine reconstructs developing VPOC from chronological seed buckets', () => {
  const now = THU_1000;
  const session = getMarketSessionContext(now).active!;
  assert.equal(session.kind, 'rth');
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
  const closed = new VolumeProfileEngine({ tickSize: TICK, now: () => THU_1600 });
  closed.seed({
    session,
    nowMs: THU_1600,
    complete: true,
    source: 'rithmic-profile',
    levels: [{ price: 7001, volume: 20 }],
  });
  assert.deepEqual(closed.getSnapshot().vpocHistory, [
    { timeMs: THU_1600 - 1000, price: 7001 },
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
