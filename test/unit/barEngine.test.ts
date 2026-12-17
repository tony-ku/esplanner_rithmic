import test from 'node:test';
import assert from 'node:assert/strict';
import { BarEngine } from '../../src/domain/barEngine.js';
import type { Bar } from '../../src/domain/types.js';

const T0 = 1_700_000_040_000; // 2023-11-14T22:14:00Z -> 60s bucket

function official(time: number, overrides: Partial<Bar> = {}): Bar {
  return {
    time,
    open: 7000,
    high: 7002,
    low: 6999,
    close: 7001,
    volume: 100,
    trades: 5,
    buyVolume: 60,
    sellVolume: 40,
    status: 'official',
    source: 'rithmic-history',
    ...overrides,
  };
}

test('first trade opens a bar and subsequent trades update OHLCV and aggressor volume', () => {
  const engine = new BarEngine(60);
  const first = engine.applyTrade({ price: 7070, size: 3, aggressor: 'buy', eventTimeMs: T0 + 1000 });
  assert.ok(first);
  assert.equal(first.isNew, true);
  assert.equal(first.corrected, false);
  assert.deepEqual(first.bar, {
    time: Math.floor(T0 / 1000),
    open: 7070,
    high: 7070,
    low: 7070,
    close: 7070,
    volume: 3,
    trades: 1,
    buyVolume: 3,
    sellVolume: 0,
    status: 'live',
    source: 'ticks',
  });

  const second = engine.applyTrade({ price: 7070.5, size: 2, aggressor: 'sell', eventTimeMs: T0 + 2000 });
  const third = engine.applyTrade({ price: 7069.75, size: 4, aggressor: 'buy', eventTimeMs: T0 + 3000 });
  const fourth = engine.applyTrade({ price: 7070.25, size: 1, aggressor: 'unknown', eventTimeMs: T0 + 59000 });
  assert.equal(second?.bar.high, 7070.5);
  assert.equal(third?.bar.low, 7069.75);
  assert.equal(fourth?.bar.close, 7070.25);
  assert.equal(fourth?.bar.open, 7070);
  assert.equal(fourth?.bar.volume, 10);
  assert.equal(fourth?.bar.trades, 4);
  assert.equal(fourth?.bar.buyVolume, 7);
  assert.equal(fourth?.bar.sellVolume, 2);
});

test('new minute starts a new bar; empty minutes are never synthesized', () => {
  const engine = new BarEngine(60);
  engine.applyTrade({ price: 7070, size: 1, aggressor: 'buy', eventTimeMs: T0 + 1000 });
  const laterBucket = T0 + 5 * 60_000 + 1000;
  const result = engine.applyTrade({ price: 7075, size: 2, aggressor: 'buy', eventTimeMs: laterBucket });
  assert.equal(result?.isNew, true);
  assert.equal(engine.getBars().length, 2);
  assert.equal(engine.getBars()[1].time - engine.getBars()[0].time, 300);
  assert.deepEqual(engine.getBars().map((b) => b.time), [
    Math.floor(T0 / 60000) * 60,
    Math.floor(laterBucket / 60000) * 60,
  ]);
});

test('late trades update the older live bucket and are marked corrected', () => {
  const engine = new BarEngine(60);
  engine.applyTrade({ price: 7070, size: 1, aggressor: 'buy', eventTimeMs: T0 + 1000 });
  engine.applyTrade({ price: 7071, size: 1, aggressor: 'buy', eventTimeMs: T0 + 61_000 });
  const late = engine.applyTrade({ price: 7068, size: 2, aggressor: 'sell', eventTimeMs: T0 + 2000 });
  assert.equal(late?.isNew, false);
  assert.equal(late?.corrected, true);
  assert.equal(late?.bar.low, 7068);
  assert.equal(late?.bar.close, 7068);
  assert.equal(late?.bar.volume, 3);
  assert.equal(engine.getBars()[0].low, 7068);
});

test('official bars override tick bars and reject further tick volume for that bucket', () => {
  const engine = new BarEngine(60);
  const bucket = Math.floor(T0 / 1000);
  engine.applyTrade({ price: 7070, size: 2, aggressor: 'buy', eventTimeMs: T0 + 1000 });
  const applied = engine.applyOfficialBar(official(bucket, { volume: 50, close: 7001 }));
  assert.ok(applied);
  assert.equal(applied.status, 'official');
  assert.equal(applied.volume, 50);
  assert.equal(engine.getBar(bucket)?.volume, 50);

  const ignored = engine.applyTrade({ price: 7075, size: 5, aggressor: 'buy', eventTimeMs: T0 + 2000 });
  assert.equal(ignored, null);
  assert.equal(engine.getBar(bucket)?.volume, 50);
  assert.equal(engine.getBar(bucket)?.close, 7001, 'official close is not mutated by late ticks');
});

test('official bar must be aligned to the configured period', () => {
  const engine = new BarEngine(60);
  assert.throws(() => engine.applyOfficialBar(official(61)), /not aligned/);
});

test('history loading deduplicates by open time, sorts ascending and prunes old bars', () => {
  const engine = new BarEngine(60, 3);
  const base = Math.floor(T0 / 1000);
  const loaded = engine.loadHistory([
    official(base + 180),
    official(base),
    official(base + 60),
    official(base + 120),
    official(base + 60, { close: 7010, volume: 200 }),
  ]);
  assert.deepEqual(loaded.map((b) => b.time), [base + 60, base + 120, base + 180]);
  assert.equal(engine.getBar(base + 60)?.volume, 200);
  assert.equal(engine.getBar(base), undefined);
  assert.equal(engine.getBars().length, 3);
});

test('invalid trades and out-of-retention late bars are ignored', () => {
  const engine = new BarEngine(60, 2);
  assert.equal(engine.applyTrade({ price: 0, size: 1, aggressor: 'buy', eventTimeMs: T0 }), null);
  assert.equal(engine.applyTrade({ price: 7000, size: 0, aggressor: 'buy', eventTimeMs: T0 }), null);
  assert.equal(engine.applyTrade({ price: 7000, size: 1, aggressor: 'buy', eventTimeMs: 0 }), null);

  engine.applyTrade({ price: 7000, size: 1, aggressor: 'buy', eventTimeMs: T0 });
  engine.applyTrade({ price: 7001, size: 1, aggressor: 'buy', eventTimeMs: T0 + 60_000 });
  const ignoredLate = engine.applyTrade({ price: 1, size: 1, aggressor: 'buy', eventTimeMs: T0 - 60_000 });
  assert.equal(ignoredLate, null);
  assert.equal(engine.getBars().length, 2);
});
