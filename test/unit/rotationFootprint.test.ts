import test from 'node:test';
import assert from 'node:assert/strict';
import { RotationBarEngine, normalizeRithmicSplit } from '../../src/domain/footprint.js';
import { RotationFootprintService } from '../../src/market/rotationFootprint.js';
import { ctWallTimeToEpochMs, VolumeProfileEngine } from '../../src/domain/valueArea.js';
import { createLogger } from '../../src/logging.js';
import type { FootprintTick, Trade } from '../../src/domain/types.js';
import type { FootprintTicksRequest, MarketDataProvider, ProviderEvent, ProviderListener, ProviderSnapshot, ProviderStatus, HistoryRequest, HistoryResult } from '../../src/providers/provider.js';
import { ProviderEventBus } from '../../src/providers/provider.js';

const T0 = ctWallTimeToEpochMs(2025, 6, 16, 10, 0);
const TICK = 0.25;

function tick(timeMs: number, price: number, size = 1, extra: Partial<FootprintTick> = {}): FootprintTick {
  return { timeMs, price, size, bidVolume: 0, askVolume: 0, ...extra };
}

test('normalizeRithmicSplit preserves trade size and rejects inconsistent over-reporting', () => {
  assert.deepEqual(normalizeRithmicSplit(10, 4, 6), { bidVolume: 4, askVolume: 6, neutralVolume: 0 });
  assert.deepEqual(normalizeRithmicSplit(10, 3, 4), { bidVolume: 3, askVolume: 4, neutralVolume: 3 });
  assert.deepEqual(normalizeRithmicSplit(10, 0, 0), { bidVolume: 0, askVolume: 0, neutralVolume: 10 });
  const scaled = normalizeRithmicSplit(10, 20, 30);
  assert.equal(scaled.bidVolume + scaled.askVolume + scaled.neutralVolume, 10);
  assert.equal(scaled.neutralVolume, 0);
});

test('rotation bars only split after N ticks against the running extreme; trigger print belongs to new bar', () => {
  const engine = new RotationBarEngine({ tickSize: TICK, rotationTicks: 4, rotationMode: 'fast', source: 'rotation' });
  const prices = [5000, 5000.25, 5000.5, 5000.25, 5000.75, 5001, 5000.25, 5000];
  let changed: ReturnType<RotationBarEngine['applyTick']> = null;
  prices.forEach((price, index) => {
    changed = engine.applyTick(tick(T0 + index * 1000, price, 2));
  });
  let bars = engine.getBars();
  assert.equal(bars.length, 2);
  assert.equal(bars[0].direction, 'up');
  assert.equal(bars[0].open, 5000);
  assert.equal(bars[0].high, 5001);
  assert.equal(bars[0].low, 5000);
  assert.equal(bars[0].close, 5000.25);
  assert.equal(bars[0].trades, 7);
  assert.equal(bars[0].volume, 14);
  assert.equal(bars[0].inProgress, false);
  assert.equal(bars[1].direction, 'down');
  assert.equal(bars[1].open, 5000);
  assert.equal(bars[1].high, 5000);
  assert.equal(bars[1].low, 5000);
  assert.equal(bars[1].close, 5000);
  assert.equal(bars[1].trades, 1);
  assert.equal(bars[1].inProgress, true);
  // The reversal print is a downtick and is counted in the new bar.
  assert.equal(bars[1].cells.length, 1);
  assert.equal(bars[1].cells[0].price, 5000);
  assert.equal(bars[1].cells[0].bidVolume, 2);
  assert.equal(bars[1].cells[0].askVolume, 0);
  // Old bar last print (5000.25 after a 5000.75 -> 5000.25 print) was a downtick = bid.
  const cellAt500025 = bars[0].cells.find((cell) => cell.price === 5000.25);
  assert.ok(cellAt500025);
  assert.equal(cellAt500025?.bidVolume, 4); // both visits at 5000.25 were downticks
  // First print had no prior direction -> explicitly neutral.
  const openingCell = bars[0].cells.find((cell) => cell.price === 5000);
  assert.equal(openingCell?.neutralVolume, 2);
  assert.equal(changed?.bars.length, 2);
  assert.equal(changed?.removedSeqs.length, 0);

  // Continue the down bar and reverse back up by exactly 4 ticks.
  const next = [
    [4999.5, 1],
    [4999.25, 1],
    [4999.75, 1],
    [4999, 1],
    [4999.75, 1],
    [5000, 1],
  ];
  next.forEach(([price, size], index) => {
    engine.applyTick(tick(T0 + (prices.length + index) * 1000, price, size));
  });
  bars = engine.getBars();
  assert.equal(bars.length, 3);
  assert.equal(bars[1].direction, 'down');
  assert.equal(bars[1].low, 4999);
  assert.equal(bars[1].inProgress, false);
  assert.equal(bars[2].direction, 'up');
  assert.equal(bars[2].open, 5000);
  assert.equal(bars[2].startTimeMs, T0 + (prices.length + 5) * 1000);
  // Uptick inside the down bar is ask volume (classification is independent of bar direction).
  const insideUp = bars[1].cells.find((cell) => cell.price === 4999.75);
  assert.ok(insideUp);
  assert.ok((insideUp?.askVolume ?? 0) > 0);
});

test('equal-price prints keep the bar, gap-through prints create one bar at the actual price, N=1 flips every move', () => {
  const engine = new RotationBarEngine({ tickSize: TICK, rotationTicks: 4, rotationMode: 'fast', source: 'rotation' });
  let i = 0;
  const push = (price: number, size = 1) => engine.applyTick(tick(T0 + (i += 1000), price, size));
  push(100);
  push(100);
  push(100);
  assert.equal(engine.getBars().length, 1);
  push(100.25);
  push(99); // jumps 5 ticks below high -> single trigger, no synthetic ticks
  let bars = engine.getBars();
  assert.equal(bars.length, 2);
  assert.equal(bars[0].high, 100.25);
  assert.equal(bars[1].open, 99);
  assert.equal(bars[1].direction, 'down');
  assert.equal(bars[1].cells.some((cell) => cell.price > 99.25 && cell.price < 100.25), false);

  const one = new RotationBarEngine({ tickSize: TICK, rotationTicks: 1, rotationMode: 'fast', source: 'rotation' });
  const prices = [50, 50, 50.25, 50, 50.25, 50.5];
  prices.forEach((price, index) => one.applyTick(tick(T0 + index * 1000, price, 1)));
  bars = one.getBars();
  // Bar 1: 50, 50, 50.25 (direction established up, no split yet);
  // 50 triggers a new down bar; 50.25 triggers a new up bar that extends to 50.5.
  assert.equal(bars.length, 3);
  assert.deepEqual(
    bars.map((bar) => bar.direction),
    ['up', 'down', 'up'],
  );
  assert.equal(bars[0].close, 50.25);
  assert.equal(bars[2].high, 50.5);
  assert.equal(bars[2].close, 50.5);
});

test('rotation bars reset at session boundary and record warm-up ticks without forming bars', () => {
  const beforeSession = ctWallTimeToEpochMs(2025, 6, 16, 8, 29);
  const sessionStart = ctWallTimeToEpochMs(2025, 6, 16, 8, 30);
  const engine = new RotationBarEngine({
    tickSize: TICK,
    rotationTicks: 4,
    rotationMode: 'fast',
    source: 'rotation',
    recordFromMs: sessionStart,
  });
  // Warm-up print before the RTH session seeds classifier direction.
  engine.applyTick(tick(beforeSession - 5000, 5000, 1));
  engine.applyTick(tick(sessionStart + 1000, 5000.25, 1)); // ask via rotation from warm-up
  engine.applyTick(tick(sessionStart + 2000, 5000.5, 1));
  engine.applyTick(tick(sessionStart + 3000, 5000.25, 1)); // bid (downtick)
  let bars = engine.getBars();
  assert.equal(bars.length, 1);
  assert.equal(bars[0].sessionKind, 'rth');
  assert.equal(bars[0].sessionDate, '2025-06-16');
  assert.equal(bars[0].cells.find((c) => c.price === 5000.25)?.askVolume, 1);
  assert.equal(bars[0].cells.find((c) => c.price === 5000.25)?.bidVolume, 1);

  // Next evening session starts a fresh bar even without a reversal.
  const eveningStart = ctWallTimeToEpochMs(2025, 6, 16, 17, 0);
  engine.applyTick(tick(eveningStart + 1000, 5100, 1));
  bars = engine.getBars();
  assert.equal(bars.length, 2);
  assert.equal(bars[0].inProgress, false);
  assert.equal(bars[1].sessionKind, 'evening');
  assert.equal(bars[1].open, 5100);
  assert.equal(bars[1].direction, 'undecided');
});

test('Rithmic split source keeps per-print bid/ask volumes in price bars', () => {
  const engine = new RotationBarEngine({ tickSize: TICK, rotationTicks: 2, rotationMode: 'fast', source: 'rithmic' });
  engine.applyTick(tick(T0, 100, 5, { bidVolume: 2, askVolume: 3 }));
  engine.applyTick(tick(T0 + 1000, 100.25, 4, { bidVolume: 0, askVolume: 4 }));
  engine.applyTick(tick(T0 + 2000, 99.5, 3, { bidVolume: 3, askVolume: 0 })); // 3 ticks below high -> new down bar
  const bars = engine.getBars();
  assert.equal(bars.length, 2);
  assert.deepEqual(
    bars[0].cells.map((cell) => [cell.price, cell.bidVolume, cell.askVolume]),
    [
      [100, 2, 3],
      [100.25, 0, 4],
    ],
  );
  assert.equal(bars[0].askVolume - bars[0].bidVolume, 5);
  assert.equal(bars[1].open, 99.5);
  assert.equal(bars[1].bidVolume, 3);
});

test('confirmed rotation bars wait for arm + retrace, split at the pivot extreme and merge failed pivots', () => {
  const engine = new RotationBarEngine({ tickSize: TICK, rotationTicks: 4, minLegTicks: 8, retracePct: 33 });
  let i = 0;
  const push = (price: number, size = 1) => engine.applyTick(tick(T0 + (i += 1000), price, size));

  const rise = [5000, 5000.25, 5000.5, 5000.75, 5001, 5001.25, 5001.5, 5001.75, 5002, 5002.25, 5002.5];
  let delta: ReturnType<RotationBarEngine['applyTick']> = null;
  for (const price of rise) delta = push(price);
  assert.ok(delta);
  assert.equal(engine.getBars().length, 1);
  assert.equal(engine.getBars()[0].minLegTicks, 8);
  assert.equal(engine.getBars()[0].retracePct, 33);
  assert.equal(engine.getBars()[0].rotationMode, 'confirmed');

  // Three ticks of retracement do not confirm (min 4 ticks for a 10-tick leg at 33%).
  for (const price of [5002.25, 5002, 5001.75]) delta = push(price);
  assert.equal(engine.getBars().length, 1);

  // Fourth tick completes the retracement and splits at the 5002.50 pivot print.
  delta = push(5001.5);
  assert.ok(delta);
  assert.equal(delta.bars.length, 2);
  assert.equal(delta.removedSeqs.length, 0);
  let bars = engine.getBars();
  assert.equal(bars.length, 2);
  const [pivot, down] = bars;
  assert.equal(pivot.seq, 1);
  assert.equal(pivot.direction, 'up');
  assert.equal(pivot.open, 5000);
  assert.equal(pivot.low, 5000);
  assert.equal(pivot.high, 5002.5);
  assert.equal(pivot.close, 5002.5);
  assert.equal(pivot.inProgress, false);
  assert.equal(pivot.trades, 11);
  assert.equal(pivot.volume, 11);
  assert.equal(pivot.endTimeMs, T0 + 11000);
  // Tail prints after the 5002.50 pivot are not part of the pivot bar:
  // the 5001.50 downtick belongs only to the down bar.
  assert.equal(pivot.cells.find((cell) => cell.price === 5001.5)?.bidVolume, 0);
  assert.equal(pivot.cells.find((cell) => cell.price === 5001.5)?.askVolume, 1);
  assert.equal(pivot.cells.find((cell) => cell.price === 5002.25)?.askVolume, 1);
  assert.equal(pivot.cells.find((cell) => cell.price === 5002.25)?.bidVolume, 0);

  assert.equal(down.seq, 2);
  assert.equal(down.direction, 'down');
  assert.equal(down.open, 5002.25);
  assert.equal(down.high, 5002.25);
  assert.equal(down.low, 5001.5);
  assert.equal(down.close, 5001.5);
  assert.equal(down.startTimeMs, T0 + 12000);
  assert.equal(down.endTimeMs, T0 + 15000);
  assert.equal(down.trades, 4);
  assert.equal(down.volume, 4);
  assert.equal(down.inProgress, true);
  assert.deepEqual(
    down.cells.map((cell) => cell.price),
    [5001.5, 5001.75, 5002, 5002.25],
  );

  // The new down leg has only retraced 4 ticks from the pivot (needs 8 to arm).
  // Taking out the pivot high before arming invalidates it and merges back.
  delta = push(5002.75);
  assert.ok(delta);
  assert.deepEqual(delta.removedSeqs, [2]);
  assert.equal(delta.bars.length, 1);
  bars = engine.getBars();
  assert.equal(bars.length, 1);
  assert.equal(bars[0].seq, 1);
  assert.equal(bars[0].inProgress, true);
  assert.equal(bars[0].direction, 'up');
  assert.equal(bars[0].high, 5002.75);
  assert.equal(bars[0].close, 5002.75);
  assert.equal(bars[0].trades, 16);
  assert.equal(bars[0].endTimeMs, T0 + 16000);

  // A later, armed reversal splits again with a fresh seq (removed seqs are not reused).
  for (const price of [5003, 5002.75, 5002.5, 5002.25, 5002]) delta = push(price);
  bars = engine.getBars();
  assert.equal(bars.length, 2);
  assert.equal(bars[0].seq, 1);
  assert.equal(bars[0].high, 5003);
  assert.equal(bars[0].close, 5003);
  assert.equal(bars[0].inProgress, false);
  assert.equal(bars[1].seq, 3);
  assert.equal(bars[1].direction, 'down');
  assert.equal(bars[1].open, 5002.75);
  assert.equal(bars[1].low, 5002);
  assert.equal(bars[1].inProgress, true);
});

test('confirmed rotation absorbs sub-arm oscillation and honors retracement percentage', () => {
  const engine = new RotationBarEngine({ tickSize: TICK, rotationTicks: 4, minLegTicks: 8, retracePct: 33 });
  let i = 0;
  const push = (price: number, size = 1) => engine.applyTick(tick(T0 + (i += 1000), price, size));
  for (let round = 0; round < 4; round += 1) {
    for (const price of [5000, 5001, 5000.75, 5001.25, 5000.25, 5001, 5000]) push(price);
  }
  let bars = engine.getBars();
  assert.equal(bars.length, 1);
  assert.equal(bars[0].direction, 'up');
  assert.equal(bars[0].high, 5001.25);
  assert.equal(bars[0].low, 5000);

  const pct = new RotationBarEngine({ tickSize: TICK, rotationTicks: 4, minLegTicks: 8, retracePct: 50 });
  let j = 0;
  const pushPct = (price: number, size = 1) => pct.applyTick(tick(T0 + (j += 1000), price, size));
  for (let k = 0; k <= 16; k += 1) pushPct(5000 + k * 0.25); // 16-tick leg to 5004
  for (const price of [5003.75, 5003.5, 5003.25, 5003]) pushPct(price); // 4 ticks off the high
  assert.equal(pct.getBars().length, 1);
  assert.equal(pct.getBars()[0].close, 5003);
  for (const price of [5002.75, 5002.5, 5002.25]) pushPct(price); // 7 ticks off the high
  assert.equal(pct.getBars().length, 1);
  pushPct(5002); // 8 ticks = 50% of the 16-tick leg confirms
  bars = pct.getBars();
  assert.equal(bars.length, 2);
  assert.equal(bars[0].high, 5004);
  assert.equal(bars[0].close, 5004);
  assert.equal(bars[0].inProgress, false);
  assert.equal(bars[1].direction, 'down');
  assert.equal(bars[1].open, 5003.75);
  assert.equal(bars[1].low, 5002);
});

test('confirmed mode flips unarmed first legs around the open, handles gaps and resets sessions', () => {
  const engine = new RotationBarEngine({ tickSize: TICK, rotationTicks: 4, minLegTicks: 8, retracePct: 33 });
  let i = 0;
  const push = (price: number) => engine.applyTick(tick(T0 + (i += 1000), price, 1));
  push(5000);
  push(4999.75);
  push(4999.25);
  let bars = engine.getBars();
  assert.equal(bars.length, 1);
  assert.equal(bars[0].direction, 'down');
  assert.equal(bars[0].low, 4999.25);

  push(5000.25); // crosses back above the open before arming -> direction flips up
  bars = engine.getBars();
  assert.equal(bars.length, 1);
  assert.equal(bars[0].direction, 'up');
  assert.equal(bars[0].low, 4999.25);
  assert.equal(bars[0].high, 5000.25);
  assert.equal(bars[0].close, 5000.25);

  push(5002.25); // gap-up extends and arms the leg (9 ticks from open)
  bars = engine.getBars();
  assert.equal(bars.length, 1);
  assert.equal(bars[0].high, 5002.25);

  const delta = push(5001.25); // gap-down 4 ticks from the pivot confirms
  assert.ok(delta);
  assert.equal(delta.removedSeqs.length, 0);
  bars = engine.getBars();
  assert.equal(bars.length, 2);
  assert.equal(bars[0].high, 5002.25);
  assert.equal(bars[0].close, 5002.25);
  assert.equal(bars[0].inProgress, false);
  assert.equal(bars[1].direction, 'down');
  assert.equal(bars[1].open, 5001.25);
  assert.equal(bars[1].low, 5001.25);
  assert.equal(
    bars[1].cells.some((cell) => cell.price > 5001.25 && cell.price < 5002.25),
    false,
  );

  const eveningStart = ctWallTimeToEpochMs(2025, 6, 16, 17, 0);
  engine.applyTick(tick(eveningStart + 1000, 5100, 1));
  bars = engine.getBars();
  assert.equal(bars.length, 3);
  assert.equal(bars[1].inProgress, false);
  assert.equal(bars[2].sessionKind, 'evening');
  assert.equal(bars[2].direction, 'undecided');
  assert.equal(bars[2].open, 5100);
});

test('confirmed rotation bars reset at session boundaries and warm up classifier without bars', () => {
  const beforeSession = ctWallTimeToEpochMs(2025, 6, 16, 8, 29);
  const sessionStart = ctWallTimeToEpochMs(2025, 6, 16, 8, 30);
  const engine = new RotationBarEngine({
    tickSize: TICK,
    rotationTicks: 4,
    minLegTicks: 8,
    retracePct: 33,
    source: 'rotation',
    recordFromMs: sessionStart,
  });
  engine.applyTick(tick(beforeSession - 5000, 5000, 1));
  engine.applyTick(tick(sessionStart + 1000, 5000.25, 1));
  engine.applyTick(tick(sessionStart + 2000, 5000.5, 1));
  engine.applyTick(tick(sessionStart + 3000, 5000.25, 1));
  let bars = engine.getBars();
  assert.equal(bars.length, 1);
  assert.equal(bars[0].sessionKind, 'rth');
  assert.equal(bars[0].sessionDate, '2025-06-16');
  assert.equal(bars[0].cells.find((cell) => cell.price === 5000.25)?.askVolume, 1);
  assert.equal(bars[0].cells.find((cell) => cell.price === 5000.25)?.bidVolume, 1);

  const eveningStart = ctWallTimeToEpochMs(2025, 6, 16, 17, 0);
  engine.applyTick(tick(eveningStart + 1000, 5100, 1));
  bars = engine.getBars();
  assert.equal(bars.length, 2);
  assert.equal(bars[0].inProgress, false);
  assert.equal(bars[1].sessionKind, 'evening');
  assert.equal(bars[1].open, 5100);
  assert.equal(bars[1].direction, 'undecided');
});

test('confirmed rotation preserves Rithmic per-print splits across a pivot re-slice', () => {
  const engine = new RotationBarEngine({
    tickSize: TICK,
    rotationTicks: 2,
    minLegTicks: 4,
    retracePct: 0,
    source: 'rithmic',
  });
  let i = 0;
  const push = (price: number, bidVolume: number, askVolume: number) =>
    engine.applyTick(tick(T0 + (i += 1000), price, bidVolume + askVolume, { bidVolume, askVolume }));
  push(100, 2, 3);
  push(100.25, 0, 4);
  push(100.5, 0, 2);
  push(100.75, 1, 1);
  push(101, 0, 5); // 4-tick leg to 101 arms
  push(100.75, 3, 0); // 1 tick back, no confirm
  push(100.5, 4, 0); // 2 ticks back confirms pivot at 101
  const bars = engine.getBars();
  assert.equal(bars.length, 2);
  assert.equal(bars[0].high, 101);
  assert.equal(bars[0].close, 101);
  assert.equal(bars[0].askVolume, 15);
  assert.equal(bars[0].bidVolume, 3);
  assert.equal(bars[0].cells.find((cell) => cell.price === 101)?.askVolume, 5);
  assert.equal(bars[0].cells.find((cell) => cell.price === 100.75)?.bidVolume, 1);
  assert.equal(bars[1].direction, 'down');
  assert.equal(bars[1].open, 100.75);
  assert.equal(bars[1].low, 100.5);
  assert.equal(bars[1].bidVolume, 7);
  assert.equal(bars[1].askVolume, 0);
});

test('VolumeProfileEngine retains canonical minute cells and updates them with live trades', () => {
  const engine = new VolumeProfileEngine({ tickSize: TICK, now: () => T0 });
  const sessionStartMs = ctWallTimeToEpochMs(2025, 6, 16, 8, 30);
  const bucketTime = Math.floor((T0 - 60_000) / 1000);
  engine.seed({
    levels: [
      { price: 5000, volume: 10 },
      { price: 5000.25, volume: 6 },
    ],
    buckets: [
      {
        timeSec: bucketTime,
        levels: [
          { price: 5000, volume: 6 },
          { price: 5000.25, volume: 4 },
        ],
        cells: [
          { price: 5000, bidVolume: 6, askVolume: 0, neutralVolume: 0 },
          { price: 5000.25, bidVolume: 0, askVolume: 4, neutralVolume: 0 },
        ],
        open: 5000,
        high: 5000.25,
        low: 5000,
        close: 5000.25,
        volume: 10,
        trades: 2,
      },
    ],
    complete: true,
    source: 'rithmic-profile',
    session: {
      kind: 'rth',
      sessionDate: '2025-06-16',
      sessionKey: 'rth:2025-06-16',
      sessionStartMs,
      sessionEndMs: sessionStartMs + 7.5 * 3600_000,
    },
    nowMs: T0,
  });
  let minutes = engine.getFootprintMinutes();
  assert.equal(minutes.length, 1);
  assert.equal(minutes[0].sessionKey, 'rth:2025-06-16');
  assert.equal(minutes[0].levels.find((c) => c.price === 5000.25)?.askVolume, 4);
  assert.equal(minutes[0].open, 5000);
  assert.equal(minutes[0].trades, 2);

  const result = engine.addTrade(5000.25, 3, T0, T0, 'sell');
  assert.equal(result.added, true);
  assert.ok(result.minute);
  assert.equal(result.minute?.levels.find((c) => c.price === 5000.25)?.bidVolume, 3);
  minutes = engine.getFootprintMinutes();
  const liveMinute = minutes.find((m) => m.time === Math.floor(T0 / 60_000) * 60);
  assert.ok(liveMinute);
  assert.equal(liveMinute?.levels[0].bidVolume, 3);
  assert.equal(liveMinute?.close, 5000.25);
});

class MockTapeProvider implements MarketDataProvider {
  readonly kind = 'rprotocol' as const;
  private readonly bus = new ProviderEventBus();
  requests: FootprintTicksRequest[] = [];
  ticks: FootprintTick[] = [];
  fail = false;
  constructor(private readonly hasHistory: boolean) {}
  async start(): Promise<never> { throw new Error('unused'); }
  async stop(): Promise<void> {}
  async loadHistory(_request: HistoryRequest): Promise<HistoryResult> { return { bars: [], complete: true, pages: 0 }; }
  async loadFootprintTicks(request: FootprintTicksRequest): Promise<{ ticks: FootprintTick[]; complete: boolean; pages: number }> {
    this.requests.push(request);
    if (this.fail) throw new Error('tick replay failed');
    return { ticks: this.ticks, complete: true, pages: 1 };
  }
  on(listener: ProviderListener): () => void { return this.bus.on(listener); }
  getStatus(): ProviderStatus { return { provider: 'rprotocol', state: 'live', plants: {} }; }
  getSnapshot(): ProviderSnapshot { return {}; }
}

function makeTrade(timeMs: number, price: number, size = 1): Trade {
  return {
    seq: 1,
    symbol: 'ESH7',
    exchange: 'CME',
    price,
    size,
    aggressor: 'unknown',
    eventTimeMs: timeMs,
    gatewayTimeMs: timeMs,
  };
}

test('RotationFootprintService loads tick tape lazily, buffers live trades at cutoff and rebuilds bars for new N', async () => {
  const provider = new MockTapeProvider(true);
  const nowMs = T0 + 600_000; // 10:10 CT
  // Tick replay covers warm-up and the recorded session from 08:30 CT through cutoff second.
  const cutoffSec = Math.floor(nowMs / 1000);
  provider.ticks = [
    tick(T0 - 5000, 5000, 2),
    tick(T0 - 4000, 5000.25, 2),
    tick(T0 - 3000, 5000.5, 2),
    tick(T0 - 2000, 5000.75, 2),
    tick(T0 - 1000, 5000.5, 2),
  ];
  const logger = createLogger('error');
  let sleepCalls = 0;
  const service = new RotationFootprintService(provider, {
    historyHours: 48,
    logger,
    getInstrument: () => ({
      symbol: 'ESH7',
      exchange: 'CME',
      displaySymbol: 'ESH7',
      tickSize: TICK,
      pricePrecision: 2,
      source: 'rprotocol',
    }),
    now: () => nowMs,
    sleep: async () => {
      sleepCalls += 1;
    },
  });
  // A live trade arrives while loading (after cutoff second boundary).
  // 4998.50 is 9 ticks below the tape high of 5000.75 -> starts a down bar.
  const afterCutoffTrade = makeTrade((cutoffSec + 1) * 1000 + 100, 4998.5, 1);
  const pending = service.getBars(4, 'rotation', 1, { rotationMode: 'fast' });
  service.applyTrade(afterCutoffTrade);
  const result = await pending;
  assert.equal(provider.requests.length, 1);
  // No wait-for-cutoff-second: replay ends at the last already-closed second
  // and the default history scope is the current session only.
  assert.equal(sleepCalls, 0);
  const sessionStartSec = Math.floor(ctWallTimeToEpochMs(2025, 6, 16, 8, 30) / 1000);
  assert.equal(provider.requests[0].toSec, cutoffSec - 1);
  assert.equal(provider.requests[0].fromSec, sessionStartSec - 900);
  assert.equal(result.status.state, 'ready');
  assert.equal(result.status.sessionsRequested, 1);
  assert.equal(result.status.coverageFromSec, sessionStartSec);
  assert.equal(result.status.coverageToSec, cutoffSec - 1);
  assert.ok(Number.isFinite(result.status.loadMs));
  assert.equal(result.bars.length, 2);
  const firstBar = result.bars[0];
  assert.equal(firstBar.rotationTicks, 4);
  assert.equal(firstBar.direction, 'up');
  assert.equal(firstBar.high, 5000.75);
  assert.equal(result.bars[1].seq, 2);
  assert.equal(result.bars[1].direction, 'down');
  assert.equal(result.bars[1].open, 4998.5);

  // Live trade reverses the down bar: 4 ticks above its low starts a new up bar.
  const events: unknown[] = [];
  service.setOnEvent((event) => events.push(event));
  service.applyTrade(makeTrade((cutoffSec + 1) * 1000 + 250, 4999.5, 2));
  const afterLive = await service.getBars(4, 'rotation', 1, { rotationMode: 'fast' });
  assert.equal(afterLive.bars.length, 3);
  assert.equal(afterLive.bars[2].direction, 'up');
  assert.equal(afterLive.bars[2].open, 4999.5);
  assert.ok(events.length > 0);
  assert.equal(provider.requests.length, 1); // tape cached

  // Changing rotationTicks rebuilds from cached tape without another replay.
  const rebuilt = await service.getBars(2, 'rotation', 1, { rotationMode: 'fast' });
  assert.equal(provider.requests.length, 1);
  assert.ok(rebuilt.bars.length >= 2);

  // Rithmic source uses per-tick split on the cached tape.
  const rithmic = await service.getBars(4, 'rithmic', 1, { rotationMode: 'fast' });
  assert.equal(rithmic.source, 'rithmic');
  assert.equal(provider.requests.length, 1);

  // Asking for more sessions reloads an earlier range once; going back to one
  // session reuses the wider cached tape.
  const twoSessions = await service.getBars(4, 'rotation', 2, { rotationMode: 'fast' });
  assert.equal(provider.requests.length, 2);
  assert.ok(provider.requests[1].fromSec < provider.requests[0].fromSec);
  assert.equal(twoSessions.status.sessionsRequested, 2);
  assert.ok(twoSessions.status.coverageFromSec <= result.status.coverageFromSec);
  const backToOne = await service.getBars(4, 'rotation', 1, { rotationMode: 'fast' });
  assert.equal(provider.requests.length, 2);
  assert.equal(backToOne.status.sessionsRequested, 1);
});

test('RotationFootprintService defaults to confirmed pivots, reports formation and caches engines per formation', async () => {
  const provider = new MockTapeProvider(true);
  const nowMs = T0 + 600_000; // 10:10 CT
  const cutoffSec = Math.floor(nowMs / 1000);
  const tape: FootprintTick[] = [];
  let j = 0;
  const add = (price: number) => tape.push(tick(T0 + (j += 1000), price, 1));
  for (let k = 0; k <= 12; k += 1) add(5000 + k * 0.25); // 12-tick up leg to 5003
  for (const price of [5002.75, 5002.5, 5002.25, 5002]) add(price); // 4-tick retrace confirms
  provider.ticks = tape;
  const service = new RotationFootprintService(provider, {
    historyHours: 48,
    logger: createLogger('error'),
    getInstrument: () => ({
      symbol: 'ESH7',
      exchange: 'CME',
      displaySymbol: 'ESH7',
      tickSize: TICK,
      pricePrecision: 2,
      source: 'rprotocol',
    }),
    now: () => nowMs,
    sleep: async () => {},
  });
  const result = await service.getBars(4, 'rotation');
  assert.equal(result.rotationMode, 'confirmed');
  assert.equal(result.minLegTicks, 8);
  assert.equal(result.retracePct, 33);
  assert.equal(result.status.rotationMode, 'confirmed');
  assert.equal(result.status.minLegTicks, 8);
  assert.equal(result.status.retracePct, 33);
  assert.equal(result.bars.length, 2);
  assert.equal(result.bars[0].seq, 1);
  assert.equal(result.bars[0].direction, 'up');
  assert.equal(result.bars[0].high, 5003);
  assert.equal(result.bars[0].close, 5003);
  assert.equal(result.bars[0].inProgress, false);
  assert.equal(result.bars[1].seq, 2);
  assert.equal(result.bars[1].direction, 'down');
  assert.equal(result.bars[1].open, 5002.75);
  assert.equal(result.bars[1].low, 5002);
  assert.equal(provider.requests.length, 1);

  // A live print back above the pivot invalidates the unarmed down leg.
  const events: any[] = [];
  service.setOnEvent((event) => events.push(event));
  service.applyTrade(makeTrade((cutoffSec + 1) * 1000 + 250, 5003.25, 2));
  const barEvent = events.find((event) => event.type === 'bars');
  assert.ok(barEvent);
  assert.equal(barEvent.rotationMode, 'confirmed');
  assert.equal(barEvent.minLegTicks, 8);
  assert.equal(barEvent.retracePct, 33);
  assert.deepEqual(barEvent.removedSeqs, [2]);
  assert.equal(barEvent.bars.length, 1);
  assert.equal(barEvent.bars[0].seq, 1);
  assert.equal(barEvent.bars[0].high, 5003.25);
  const afterMerge = await service.getBars(4, 'rotation');
  assert.equal(afterMerge.bars.length, 1);
  assert.equal(afterMerge.bars[0].seq, 1);
  assert.equal(afterMerge.bars[0].high, 5003.25);
  assert.equal(afterMerge.bars[0].inProgress, true);

  // Changing formation parameters rebuilds from the cached tape without another replay.
  const tighter = await service.getBars(4, 'rotation', 1, {
    rotationMode: 'confirmed',
    minLegTicks: 16,
    retracePct: 0,
  });
  assert.equal(provider.requests.length, 1);
  assert.equal(tighter.minLegTicks, 16);
  assert.equal(tighter.retracePct, 0);
  assert.equal(tighter.bars.length, 1); // 13-tick leg never arms at minLeg 16
  assert.equal(tighter.status.barCount, 1);
  const fast = await service.getBars(4, 'rotation', 1, { rotationMode: 'fast', retracePct: 100 });
  assert.equal(provider.requests.length, 1);
  assert.equal(fast.rotationMode, 'fast');
  assert.equal(fast.retracePct, 100);
  assert.ok(fast.bars.length >= 2);
  // Clamps requested values consistently with the frontend settings normalizer.
  const clamped = await service.getBars(4, 'rotation', 1, {
    rotationMode: 'confirmed',
    minLegTicks: 2,
    retracePct: 999,
  });
  assert.equal(clamped.minLegTicks, 4);
  assert.equal(clamped.retracePct, 100);
});

test('RotationFootprintService automatically retries failed history replay while keeping live bars', async () => {
  const provider = new MockTapeProvider(true);
  provider.fail = true;
  provider.ticks = [
    tick(T0 - 4000, 5000, 2),
    tick(T0 - 3000, 5000.25, 2),
    tick(T0 - 2000, 5000.5, 2),
  ];
  const nowMs = T0 + 600_000;
  const service = new RotationFootprintService(provider, {
    historyHours: 48,
    logger: createLogger('error'),
    getInstrument: () => ({
      symbol: 'ESH7',
      exchange: 'CME',
      displaySymbol: 'ESH7',
      tickSize: TICK,
      pricePrecision: 2,
      source: 'rprotocol',
    }),
    now: () => nowMs,
    retryBaseMs: 50,
  });
  const events: any[] = [];
  service.setOnEvent((event) => events.push(event));
  const first = await service.getBars(4, 'rotation');
  assert.equal(first.status.state, 'error');
  assert.equal(first.bars.length, 0);
  assert.equal(first.status.retrying, true);

  // While history is unavailable, live prints still form bars.
  service.applyTrade(makeTrade((Math.floor(nowMs / 1000) + 1) * 1000 + 50, 5001, 1));
  const live = await service.getBars(4, 'rotation');
  assert.equal(live.bars.length, 1);
  assert.equal(live.bars[0].open, 5001);

  // The background retry succeeds and replaces the live-only display with the
  // historical tape, emitting a reset so subscribed clients refetch.
  provider.fail = false;
  const deadline = Date.now() + 1000;
  let recovered: any = null;
  while (Date.now() < deadline) {
    const current = await service.getBars(4, 'rotation');
    if (current.status.state === 'ready') {
      recovered = current;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(recovered);
  assert.equal(recovered.status.retrying, undefined);
  assert.ok(provider.requests.length >= 2);
  assert.ok(recovered.bars.some((bar: any) => bar.open === 5000));
  assert.ok(events.some((event) => event.type === 'reset'));
  await service.getBars(4, 'rotation');
});

test('RotationFootprintService falls back to live-only when replay fails or provider has no history', async () => {
  const logger = createLogger('error');
  const provider = new MockTapeProvider(true);
  provider.fail = true;
  const nowMs = T0 + 60_000;
  const service = new RotationFootprintService(provider, {
    historyHours: 48,
    logger,
    getInstrument: () => ({
      symbol: 'ESH7',
      exchange: 'CME',
      displaySymbol: 'ESH7',
      tickSize: TICK,
      pricePrecision: 2,
      source: 'rprotocol',
    }),
    now: () => nowMs,
    sleep: async () => {},
  });
  const pending = service.getBars(4, 'rotation');
  service.applyTrade(makeTrade((Math.floor(nowMs / 1000) + 1) * 1000 + 50, 5000, 2));
  const result = await pending;
  assert.equal(result.status.state, 'error');
  assert.ok(result.status.detail?.includes('tick replay failed'));
  assert.equal(result.bars.length, 1);
  assert.equal(result.bars[0].open, 5000);

  const noHistoryProvider = new MockTapeProvider(false);
  (noHistoryProvider as unknown as { loadFootprintTicks?: unknown }).loadFootprintTicks = undefined;
  const liveOnly = new RotationFootprintService(noHistoryProvider, {
    historyHours: 48,
    logger,
    getInstrument: () => ({
      symbol: 'ESH7',
      exchange: 'CME',
      displaySymbol: 'ESH7',
      tickSize: TICK,
      pricePrecision: 2,
      source: 'plugin',
    }),
    now: () => nowMs,
    sleep: async () => {},
  });
  const livePending = liveOnly.getBars(4, 'rotation');
  liveOnly.applyTrade(makeTrade(nowMs - 1000, 5001, 1));
  const liveResult = await livePending;
  assert.equal(liveResult.status.state, 'live-only');
  assert.equal(liveResult.bars.length, 1);
  assert.equal(liveResult.bars[0].open, 5001);
});
