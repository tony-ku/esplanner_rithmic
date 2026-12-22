import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  HEATMAP_BUCKET_MS,
  HeatmapEngine,
  aggregateHeatmapBuckets,
  type HeatmapBucket,
  type HeatmapLiquiditySample,
} from '../../src/domain/heatmap.js';
import { MboBookEngine } from '../../src/domain/mboBook.js';
import type { Instrument, MboFlowSignal, Trade } from '../../src/domain/types.js';
import { HeatmapDiskStore, decodeHeatmapRecord, encodeHeatmapBucket } from '../../src/market/heatmapStore.js';
import { loadConfig } from '../../src/config.js';

const instrument: Instrument = {
  symbol: 'ESH7',
  exchange: 'CME',
  displaySymbol: 'ESH7',
  tickSize: 0.25,
  pricePrecision: 2,
  source: 'config',
};

const liquidity: HeatmapLiquiditySample = {
  source: 'mbo',
  bandLow: 4990,
  bandHigh: 5010,
  levels: [
    { price: 5000, bid: 10, ask: 0 },
    { price: 5000.25, bid: 0, ask: 12 },
    { price: 5000.5, bid: 0, ask: 8 },
  ],
};

function makeTrade(overrides: Partial<Trade>): Trade {
  return {
    seq: 1,
    symbol: 'ESH7',
    exchange: 'CME',
    price: 5000.25,
    size: 5,
    aggressor: 'buy',
    eventTimeMs: 1_700_000_000_000,
    gatewayTimeMs: 1_700_000_000_000,
    ...overrides,
  };
}

test('HeatmapEngine records liquidity and trades into 250ms buckets', () => {
  const engine = new HeatmapEngine({ bucketMs: 250 });
  assert.equal(engine.setInstrument(instrument), true);
  const t0 = 1_700_000_000_000;
  engine.recordTrade(makeTrade({ eventTimeMs: t0 + 50, price: 5000.25, size: 7, aggressor: 'buy' }));
  engine.recordTrade(makeTrade({ eventTimeMs: t0 + 80, price: 5000, size: 3, aggressor: 'sell' }));
  assert.deepEqual(engine.advance(t0 + 100, liquidity), []);
  const buckets = engine.advance(t0 + 300, liquidity);
  assert.equal(buckets.length, 1);
  const bucket = buckets[0];
  assert.equal(bucket.timeMs, t0);
  assert.equal(bucket.durationMs, HEATMAP_BUCKET_MS);
  assert.equal(bucket.source, 'mbo');
  assert.equal(bucket.bandLow, 4990);
  assert.equal(bucket.bandHigh, 5010);
  assert.equal(bucket.lastTradePrice, 5000);
  assert.deepEqual(bucket.levels, liquidity.levels);
  assert.deepEqual(bucket.trades, [
    { price: 5000, buy: 0, sell: 3, unknown: 0, trades: 1 },
    { price: 5000.25, buy: 7, sell: 0, unknown: 0, trades: 1 },
  ]);
  assert.deepEqual(engine.getBuckets(t0, t0 + 500).map((item) => item.timeMs), [t0]);
});

test('HeatmapEngine classifies unknown aggressors with the tick rule fallback', () => {
  const engine = new HeatmapEngine();
  engine.setInstrument(instrument);
  const t0 = 1_700_000_000_000;
  engine.recordTrade(makeTrade({ eventTimeMs: t0, price: 5000, size: 2, aggressor: 'unknown' }));
  engine.recordTrade(makeTrade({ eventTimeMs: t0 + 10, price: 5000.25, size: 3, aggressor: 'unknown' }));
  engine.recordTrade(makeTrade({ eventTimeMs: t0 + 20, price: 5000.25, size: 4, aggressor: 'unknown' }));
  engine.recordTrade(makeTrade({ eventTimeMs: t0 + 30, price: 5000, size: 5, aggressor: 'unknown' }));
  engine.advance(t0, liquidity);
  const bucket = engine.advance(t0 + 250, liquidity)[0];
  const byPrice = new Map(bucket.trades.map((cell) => [cell.price, cell]));
  assert.equal(byPrice.get(5000)?.unknown, 2);
  assert.equal(byPrice.get(5000.25)?.buy, 7);
  assert.equal(byPrice.get(5000)?.sell, 5);
});

test('HeatmapEngine folds consumed and replenished size into refill cycles', () => {
  const engine = new HeatmapEngine({ cycleWindowMs: 5000 });
  engine.setInstrument(instrument);
  const t0 = 1_700_000_000_000;
  engine.advance(t0, liquidity);
  engine.recordFlow({ timeMs: t0 + 100, side: 'sell', price: 5000.25, consumedDelta: 10, eventType: 'consume' });
  engine.recordFlow({ timeMs: t0 + 150, side: 'buy', price: 5000, pulledDelta: 4, eventType: 'pull' });
  const first = engine.advance(t0 + 250, liquidity)[0];
  assert.equal(first.flow.length, 2);
  const ask = first.flow.find((cell) => cell.price === 5000.25);
  assert.equal(ask?.askConsumed, 10);
  assert.equal(ask?.askCycles, 0);
  // Replenish 6 within the window, then replenish another 6 (only 4 pending).
  engine.recordFlow({ timeMs: t0 + 300, side: 'sell', price: 5000.25, addedDelta: 6, eventType: 'add' });
  engine.recordFlow({ timeMs: t0 + 340, side: 'sell', price: 5000.25, addedDelta: 6, eventType: 'add' });
  const second = engine.advance(t0 + 500, liquidity)[0];
  const ask2 = second.flow.find((cell) => cell.price === 5000.25);
  assert.equal(ask2?.askReplenished, 10);
  assert.equal(ask2?.askCycles, 2);
  // A replenishment after the cycle window does not count.
  engine.recordFlow({ timeMs: t0 + 6000, side: 'sell', price: 5000.25, consumedDelta: 5 });
  engine.recordFlow({ timeMs: t0 + 11001, side: 'sell', price: 5000.25, addedDelta: 5 });
  engine.advance(t0 + 6000, liquidity);
  const late = engine.advance(t0 + 11250, liquidity);
  const askLate = late[late.length - 1].flow.find((cell) => cell.price === 5000.25);
  assert.equal(askLate?.askReplenished ?? 0, 0);
  assert.equal(askLate?.askCycles ?? 0, 0);
});

test('HeatmapEngine treats missing liquidity as a gap rather than zero liquidity', () => {
  const engine = new HeatmapEngine({ bucketMs: 250 });
  engine.setInstrument(instrument);
  const t0 = 1_700_000_000_000;
  engine.advance(t0, liquidity);
  engine.advance(t0 + 250, liquidity);
  assert.deepEqual(engine.advance(t0 + 500, null), []);
  assert.equal(engine.getMemoryCoverage().openBucketMs, undefined);
  engine.advance(t0 + 1000, liquidity);
  const buckets = engine.advance(t0 + 1250, liquidity);
  assert.deepEqual(buckets.map((bucket) => bucket.timeMs), [t0 + 1000]);
  assert.equal(engine.getBuckets().some((bucket) => bucket.timeMs === t0 + 500), false);
});

test('HeatmapEngine keeps L2 buckets free of MBO flow and resets on instrument change', () => {
  const engine = new HeatmapEngine();
  engine.setInstrument(instrument);
  const t0 = 1_700_000_000_000;
  engine.advance(t0, liquidity);
  engine.recordFlow({ timeMs: t0 + 10, side: 'buy', price: 5000, consumedDelta: 5 });
  const [bucket] = engine.advance(t0 + 250, { source: 'l2', levels: liquidity.levels });
  assert.equal(bucket.source, 'l2');
  assert.deepEqual(bucket.flow, []);
  assert.equal(engine.setInstrument({ ...instrument, symbol: 'NQH7' }), true);
  assert.deepEqual(engine.getBuckets(), []);
  assert.equal(engine.setInstrument({ ...instrument, symbol: 'NQH7' }), false);
});

test('aggregateHeatmapBuckets sums trades/flow and keeps the last liquidity snapshot', () => {
  const t0 = 1_700_000_000_000;
  const make = (offset: number, buy: number, bid: number): HeatmapBucket => ({
    timeMs: t0 + offset,
    durationMs: 250,
    source: 'mbo',
    bandLow: 4990 + offset / 100000,
    bandHigh: 5010 + offset / 100000,
    lastTradePrice: 5000 + offset / 1000,
    levels: [{ price: 5000, bid, ask: 1 }],
    trades: [{ price: 5000.25, buy, sell: 1, unknown: 0, trades: 1 }],
    flow: [{
      price: 5000.25,
      bidConsumed: 0,
      bidReplenished: 0,
      bidPulled: 0,
      bidCycles: 0,
      askConsumed: 2,
      askReplenished: offset === 250 ? 2 : 0,
      askPulled: 0,
      askCycles: offset === 250 ? 1 : 0,
    }],
  });
  const aggregated = aggregateHeatmapBuckets([make(0, 3, 10), make(250, 4, 12), make(500, 5, 9), make(750, 6, 8)], 1000);
  assert.equal(aggregated.length, 1);
  assert.equal(aggregated[0].timeMs, t0);
  assert.equal(aggregated[0].durationMs, 1000);
  assert.equal(aggregated[0].bandLow, 4990 + 750 / 100000);
  assert.equal(aggregated[0].bandHigh, 5010 + 750 / 100000);
  assert.equal(aggregated[0].lastTradePrice, 5000.75);
  assert.deepEqual(aggregated[0].levels, [{ price: 5000, bid: 8, ask: 1 }]);
  assert.equal(aggregated[0].trades[0].buy, 18);
  assert.equal(aggregated[0].trades[0].sell, 4);
  assert.equal(aggregated[0].flow[0].askConsumed, 8);
  assert.equal(aggregated[0].flow[0].askReplenished, 2);
  assert.equal(aggregated[0].flow[0].askCycles, 1);
  // Gaps split aggregation rather than extending a column across missing data.
  const withGap = aggregateHeatmapBuckets([make(0, 1, 1), make(500, 2, 1)], 1000);
  assert.equal(withGap.length, 2);
  assert.equal(withGap[1].timeMs, t0 + 500);
});

test('MboBookEngine flow listener reports consumption, adds and trade reclassification', () => {
  const mbo = new MboBookEngine();
  const signals: MboFlowSignal[] = [];
  mbo.setFlowListener((signal) => signals.push(signal));
  const t0 = 1_700_000_000_000;
  mbo.loadSnapshot(
    [{ side: 'sell', price: 5000.25, orders: [{ orderId: 'ask-1', size: 10, priority: '1' }] }],
    '1',
    [],
    t0,
    'ESH7',
    'CME',
  );
  // Delete arrives before its fill print: recorded as pulled, then reclassified.
  mbo.applyUpdates([{ updateType: 'delete', side: 'sell', price: 5000.25, size: 0, priority: '1', orderId: 'ask-1' }], '2', t0 + 10);
  mbo.recordTrade({ timeMs: t0 + 20, price: 5000.25, size: 4, aggressor: 'buy' });
  mbo.applyUpdates(
    [
      { updateType: 'new', side: 'sell', price: 5000.25, size: 4, priority: '3', orderId: 'ask-2' },
      { updateType: 'new', side: 'buy', price: 5000, size: 3, priority: '4', orderId: 'bid-1' },
    ],
    '3',
    t0 + 30,
  );
  const consumed = signals.filter((signal) => signal.side === 'sell').reduce((sum, signal) => sum + (signal.consumedDelta ?? 0), 0);
  const pulled = signals.filter((signal) => signal.side === 'sell').reduce((sum, signal) => sum + (signal.pulledDelta ?? 0), 0);
  assert.equal(consumed, 4);
  assert.equal(pulled, 6);
  assert.ok(signals.some((signal) => signal.eventType === 'reclassify'));
  assert.equal(signals.filter((signal) => signal.side === 'buy').reduce((sum, signal) => sum + (signal.addedDelta ?? 0), 0), 3);
  assert.equal(mbo.getAggregatedLevels().length, 2);
});

test('HeatmapDiskStore persists, compresses, reloads and skips corrupt lines', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heatmap-store-'));
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const t0 = hour + 1000;
  const bucket: HeatmapBucket = {
    timeMs: t0,
    durationMs: 250,
    source: 'mbo',
    bandLow: 4980,
    bandHigh: 5020,
    lastTradePrice: 5000.25,
    levels: [{ price: 5000, bid: 10, ask: 2 }],
    trades: [{ price: 5000.25, buy: 4, sell: 1, unknown: 0, trades: 2 }],
    flow: [{
      price: 5000.25,
      bidConsumed: 0,
      bidReplenished: 0,
      bidPulled: 0,
      bidCycles: 0,
      askConsumed: 3,
      askReplenished: 2,
      askPulled: 0,
      askCycles: 1,
    }],
  };
  const store = new HeatmapDiskStore({ rootDir: root, retentionHours: 48, maxBytes: 10 * 1024 * 1024 });
  store.setNamespace('ESH7', 'CME');
  store.append(bucket);
  store.append({ ...bucket, timeMs: t0 + 250 });
  assert.deepEqual(store.loadRange(t0, t0 + 500).map((item) => item.timeMs), [t0, t0 + 250]);
  // Simulate a crash with a truncated trailing line, then reload from disk.
  const active = path.join(root, 'ESH7_CME', `heatmap-${hour}.ndjson`);
  fs.appendFileSync(active, '{"v":1,"t":');
  store.close();
  const gz = fs.readdirSync(path.join(root, 'ESH7_CME')).find((name) => name.endsWith('.ndjson.gz'));
  assert.ok(gz);
  const reopened = new HeatmapDiskStore({ rootDir: root, retentionHours: 48, maxBytes: 10 * 1024 * 1024 });
  reopened.setNamespace('ESH7', 'CME');
  const loaded = reopened.loadRange(t0, t0 + 500);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].source, 'mbo');
  assert.equal(loaded[0].bandLow, 4980);
  assert.equal(loaded[0].bandHigh, 5020);
  assert.equal(loaded[0].lastTradePrice, 5000.25);
  assert.equal(loaded[0].flow[0].askCycles, 1);
  // Corrupt records are ignored rather than breaking decoding.
  assert.equal(decodeHeatmapRecord({ v: 1, t: 'bad' }), null);
  assert.equal(decodeHeatmapRecord({ v: 99, t: t0 }), null);
  const encoded = encodeHeatmapBucket(bucket);
  assert.equal(encoded.s, 'm');
  assert.equal(encoded.bl, 4980);
  assert.equal(encoded.bh, 5020);
  assert.equal(encoded.p, 5000.25);
  // Records written before band metadata still decode without a band.
  const legacy = decodeHeatmapRecord({ v: 1, t: t0, s: 'l', l: [[5000, 1, 0]], tr: [], fl: [] });
  assert.equal(legacy?.bandLow, undefined);
  const gzText = zlib.gunzipSync(fs.readFileSync(path.join(root, 'ESH7_CME', gz))).toString('utf8');
  assert.match(gzText, /"v":1/);
  reopened.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('loadConfig parses heatmap persistence settings and rejects invalid values', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    DATA_PROVIDER: 'plugin',
    PLUGIN_BRIDGE_HTTP_URL: 'http://127.0.0.1:39001',
    PLUGIN_BRIDGE_WS_URL: 'ws://127.0.0.1:39001/v1/stream',
    PLUGIN_BRIDGE_TOKEN: 'test-token',
    PLUGIN_SYMBOL: 'ESH7',
    PLUGIN_EXCHANGE: 'CME',
  };
  const defaults = loadConfig(baseEnv);
  assert.equal(defaults.heatmapPersist, true);
  assert.ok(defaults.heatmapDir && defaults.heatmapDir.endsWith(path.join('data', 'heatmap')));
  assert.equal(defaults.heatmapRetentionHours, 48);
  assert.equal(defaults.heatmapMaxBytes, 1024 * 1024 * 1024);
  const custom = loadConfig({
    ...baseEnv,
    HEATMAP_PERSIST: 'off',
    HEATMAP_DIR: 'custom-heatmap',
    HEATMAP_RETENTION_HOURS: '12',
    HEATMAP_MAX_BYTES: '5242880',
  });
  assert.equal(custom.heatmapPersist, false);
  assert.ok(custom.heatmapDir && custom.heatmapDir.endsWith('custom-heatmap'));
  assert.equal(custom.heatmapRetentionHours, 12);
  assert.equal(custom.heatmapMaxBytes, 5242880);
  assert.throws(() => loadConfig({ ...baseEnv, HEATMAP_PERSIST: 'sometimes' }), /HEATMAP_PERSIST/);
  assert.throws(() => loadConfig({ ...baseEnv, HEATMAP_RETENTION_HOURS: '0' }), /HEATMAP_RETENTION_HOURS/);
  assert.throws(() => loadConfig({ ...baseEnv, HEATMAP_MAX_BYTES: '10' }), /HEATMAP_MAX_BYTES/);
});

test('HeatmapDiskStore enforces retention and capacity by deleting oldest finalized segments', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heatmap-retention-'));
  const dir = path.join(root, 'ESH7_CME');
  fs.mkdirSync(dir, { recursive: true });
  const nowHour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const oldHour = nowHour - 10 * 3_600_000;
  const oldFile = path.join(dir, `heatmap-${oldHour}.ndjson.gz`);
  const recentFile = path.join(dir, `heatmap-${nowHour}.ndjson.gz`);
  const payload = zlib.gzipSync(Buffer.from(`${JSON.stringify({ v: 1, t: oldHour, s: 'l', l: [], tr: [], fl: [] })}\n`));
  fs.writeFileSync(oldFile, payload);
  fs.writeFileSync(recentFile, payload);
  const store = new HeatmapDiskStore({ rootDir: root, retentionHours: 2, maxBytes: 10 * 1024 * 1024 });
  store.setNamespace('ESH7', 'CME');
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(recentFile), true);
  // Capacity cleanup removes the next-oldest finalized segment but keeps the active hour.
  const olderInWindow = nowHour - 3_600_000;
  const extra = path.join(dir, `heatmap-${olderInWindow}.ndjson.gz`);
  fs.writeFileSync(extra, Buffer.alloc(2 * 1024 * 1024, 1));
  const limited = new HeatmapDiskStore({ rootDir: root, retentionHours: 48, maxBytes: 1024 * 1024 });
  limited.setNamespace('ESH7', 'CME');
  assert.equal(fs.existsSync(extra), false);
  assert.equal(fs.existsSync(recentFile), true);
  limited.close();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});
