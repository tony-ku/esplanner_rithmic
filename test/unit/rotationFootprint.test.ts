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
  const engine = new RotationBarEngine({ tickSize: TICK, rotationTicks: 4, source: 'rotation' });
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
  assert.equal(changed?.length, 2);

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
  const engine = new RotationBarEngine({ tickSize: TICK, rotationTicks: 4, source: 'rotation' });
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

  const one = new RotationBarEngine({ tickSize: TICK, rotationTicks: 1, source: 'rotation' });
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
  const engine = new RotationBarEngine({ tickSize: TICK, rotationTicks: 2, source: 'rithmic' });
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
  const pending = service.getBars(4, 'rotation');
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
  const afterLive = await service.getBars(4, 'rotation');
  assert.equal(afterLive.bars.length, 3);
  assert.equal(afterLive.bars[2].direction, 'up');
  assert.equal(afterLive.bars[2].open, 4999.5);
  assert.ok(events.length > 0);
  assert.equal(provider.requests.length, 1); // tape cached

  // Changing rotationTicks rebuilds from cached tape without another replay.
  const rebuilt = await service.getBars(2, 'rotation');
  assert.equal(provider.requests.length, 1);
  assert.ok(rebuilt.bars.length >= 2);

  // Rithmic source uses per-tick split on the cached tape.
  const rithmic = await service.getBars(4, 'rithmic');
  assert.equal(rithmic.source, 'rithmic');
  assert.equal(provider.requests.length, 1);

  // Asking for more sessions reloads an earlier range once; going back to one
  // session reuses the wider cached tape.
  const twoSessions = await service.getBars(4, 'rotation', 2);
  assert.equal(provider.requests.length, 2);
  assert.ok(provider.requests[1].fromSec < provider.requests[0].fromSec);
  assert.equal(twoSessions.status.sessionsRequested, 2);
  assert.ok(twoSessions.status.coverageFromSec <= result.status.coverageFromSec);
  const backToOne = await service.getBars(4, 'rotation', 1);
  assert.equal(provider.requests.length, 2);
  assert.equal(backToOne.status.sessionsRequested, 1);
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
