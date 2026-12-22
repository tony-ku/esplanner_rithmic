import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config.js';
import { createLogger } from '../../src/logging.js';
import { ProviderEventBus } from '../../src/providers/provider.js';
import type {
  HistoryRequest,
  HistoryResult,
  MarketDataProvider,
  ProviderEvent,
  ProviderListener,
  ProviderSnapshot,
  ProviderStatus,
} from '../../src/providers/provider.js';
import type { Instrument } from '../../src/domain/types.js';

const silent = createLogger('silent');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class MockHeatmapProvider implements MarketDataProvider {
  readonly kind = 'rprotocol' as const;
  private readonly bus = new ProviderEventBus();
  constructor(private readonly instrumentValue: Instrument) {}
  async start(): Promise<Instrument> {
    return this.instrumentValue;
  }
  async stop(): Promise<void> {}
  async loadHistory(_request: HistoryRequest): Promise<HistoryResult> {
    return { bars: [], complete: true, pages: 0 };
  }
  on(listener: ProviderListener): () => void {
    return this.bus.on(listener);
  }
  getStatus(): ProviderStatus {
    return { provider: 'rprotocol', state: 'live', plants: {} };
  }
  getSnapshot(): ProviderSnapshot {
    return {};
  }
  emit(event: ProviderEvent): void {
    this.bus.emit(event);
  }
}

const instrument: Instrument = {
  symbol: 'ESH7',
  exchange: 'CME',
  displaySymbol: 'ESH7',
  tickSize: 0.25,
  pricePrecision: 2,
  source: 'rprotocol',
};

function makeConfig(rootDir: string): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    provider: 'rprotocol',
    logLevel: 'silent',
    barPeriodSec: 60,
    historyHours: 0.1,
    uiPushHz: 30,
    topBookLevels: 10,
    maxBars: 5000,
    mboEnabled: true,
    heatmapPersist: true,
    heatmapDir: rootDir,
    heatmapRetentionHours: 24 * 30,
    heatmapMaxBytes: 64 * 1024 * 1024,
  };
}

function bookSnapshot(timeMs: number) {
  return {
    symbol: 'ESH7',
    exchange: 'CME',
    timeMs,
    state: 'synced' as const,
    bids: [
      { price: 7000, size: 12, orders: 2, implicitSize: 0 },
      { price: 6999.75, size: 8, orders: 1, implicitSize: 0 },
    ],
    asks: [
      { price: 7000.25, size: 9, orders: 2, implicitSize: 0 },
      { price: 7000.5, size: 5, orders: 1, implicitSize: 0 },
    ],
  };
}

function trade(timeMs: number, price: number, size: number, aggressor: 'buy' | 'sell', seq: number) {
  return {
    seq,
    symbol: 'ESH7',
    exchange: 'CME',
    price,
    size,
    aggressor,
    eventTimeMs: timeMs,
    gatewayTimeMs: timeMs,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
}

test('heatmap REST/WS: L2 fallback, MBO flow features, history paging, persistence and instrument reset', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heatmap-app-'));
  let nowMs = Math.floor(Date.now() / 250) * 250;
  const startMs = nowMs;
  const provider = new MockHeatmapProvider(instrument);
  const config = makeConfig(root);
  const instance = createApp({
    config,
    provider,
    logger: silent,
    now: () => nowMs,
    sleep: async () => undefined,
  });
  let ws: WebSocket | undefined;
  t.after(async () => {
    try {
      ws?.terminate();
    } catch {
      // ignore
    }
    await instance.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await instance.start();
  await sleep(20);

  const port = (instance.httpServer.address() as AddressInfo).port;
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const messages: any[] = [];
  ws.on('message', (data) => messages.push(JSON.parse(String(data))));
  await new Promise<void>((resolve, reject) => {
    ws?.once('open', () => resolve());
    ws?.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'heatmap-subscribe', historyMs: 60000 }));

  // 1. L2 fallback bucket while MBO is not synced.
  provider.emit({ type: 'book', book: bookSnapshot(nowMs) });
  provider.emit({ type: 'trade', trade: trade(nowMs + 20, 7000, 4, 'sell', 1) });
  provider.emit({ type: 'trade', trade: trade(nowMs + 40, 7000.25, 6, 'buy', 2) });
  nowMs += 250;
  const l2Buckets = instance.service.flushHeatmap(nowMs);
  assert.equal(l2Buckets.length, 1);
  assert.equal(l2Buckets[0].source, 'l2');
  assert.deepEqual(l2Buckets[0].flow, []);
  assert.equal(l2Buckets[0].levels.find((level) => level.price === 7000)?.bid, 12);
  assert.equal(l2Buckets[0].levels.find((level) => level.price === 7000.25)?.ask, 9);
  assert.deepEqual(l2Buckets[0].trades, [
    { price: 7000, buy: 0, sell: 4, unknown: 0, trades: 1 },
    { price: 7000.25, buy: 6, sell: 0, unknown: 0, trades: 1 },
  ]);

  // Initial WS snapshot covers the L2 fallback bucket.
  await waitFor(() => messages.some((msg) => msg.type === 'heatmap-snapshot'));
  const firstSnapshot = messages.find((msg) => msg.type === 'heatmap-snapshot');
  assert.equal(firstSnapshot.buckets.length, 1);
  assert.equal(firstSnapshot.buckets[0].source, 'l2');
  assert.equal(firstSnapshot.persistence.enabled, true);

  // 2. MBO sync + three consumption/replenishment cycles at the ask.
  provider.emit({
    type: 'mboSnapshot',
    symbol: 'ESH7',
    exchange: 'CME',
    sequence: '10',
    frames: [
      { side: 'buy', price: 7000, orders: [{ orderId: 'b1', size: 30, priority: '1' }] },
      { side: 'sell', price: 7000.25, orders: [{ orderId: 'a1', size: 20, priority: '2' }] },
    ],
    updates: [],
    timeMs: nowMs,
  });
  provider.emit({
    type: 'mboStatus',
    status: { state: 'synced', symbol: 'ESH7', exchange: 'CME', sequence: '10', ordersCount: 2, lastUpdateMs: nowMs },
  });
  const mboBucketTimes: number[] = [];
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const orderId = cycle === 0 ? 'a1' : `a-${cycle + 1}`;
    provider.emit({ type: 'trade', trade: trade(nowMs + 20, 7000.25, 20, 'buy', 10 + cycle) });
    provider.emit({
      type: 'mboUpdate',
      sequence: `${11 + cycle * 2}`,
      timeMs: nowMs + 30,
      updates: [{ updateType: 'delete', side: 'sell', price: 7000.25, size: 0, priority: '2', orderId }],
    });
    provider.emit({
      type: 'mboUpdate',
      sequence: `${12 + cycle * 2}`,
      timeMs: nowMs + 40,
      updates: [{ updateType: 'new', side: 'sell', price: 7000.25, size: 20, priority: `${5 + cycle}`, orderId: `a-${cycle + 2}` }],
    });
    mboBucketTimes.push(nowMs);
    nowMs += 250;
    instance.service.flushHeatmap(nowMs);
  }

  // Live updates deliver the MBO buckets.
  await waitFor(() => messages.filter((msg) => msg.type === 'heatmap-update').length > 0);
  const updates = messages.filter((msg) => msg.type === 'heatmap-update');
  const liveBuckets = updates.flatMap((msg) => msg.buckets);
  for (const timeMs of mboBucketTimes) {
    const bucket = liveBuckets.find((entry: any) => entry.timeMs === timeMs);
    assert.ok(bucket, `missing live MBO bucket ${timeMs}`);
    assert.equal(bucket.source, 'mbo');
    assert.equal(typeof bucket.bandLow, 'number');
    assert.equal(typeof bucket.bandHigh, 'number');
    assert.ok(bucket.bandHigh - bucket.bandLow >= 20);
    const flow = bucket.flow.find((cell: any) => cell.price === 7000.25);
    assert.ok(flow, 'expected ask-side flow cell');
    assert.equal(flow.askConsumed, 20);
    assert.equal(flow.askReplenished, 20);
    assert.equal(flow.askCycles, 1);
    const askTrade = bucket.trades.find((cell: any) => cell.price === 7000.25);
    assert.equal(askTrade?.buy, 20);
  }

  // Aggregated REST range includes both the L2 and MBO buckets.
  const rangeBody = (await (
    await fetch(`http://127.0.0.1:${port}/api/heatmap?fromMs=${startMs - 500}&toMs=${nowMs + 1}&targetMs=250`)
  ).json()) as any;
  assert.equal(rangeBody.buckets.length, 4);
  assert.equal(rangeBody.buckets[0].source, 'l2');
  assert.equal(rangeBody.buckets[3].source, 'mbo');
  const restFlow = rangeBody.buckets[3].flow.find((cell: any) => cell.price === 7000.25);
  assert.equal(restFlow.askCycles, 1);
  assert.equal(rangeBody.persistence.enabled, true);
  assert.match(rangeBody.persistence.namespace, /ESH7_CME/);

  // 3. Advance through a 70 second range to populate >60s of recorded history.
  nowMs += 70_000;
  instance.service.flushHeatmap(nowMs);
  const snapshotBody = (await (
    await fetch(`http://127.0.0.1:${port}/api/heatmap?historyMs=60000`)
  ).json()) as any;
  assert.equal(snapshotBody.buckets.length > 0, true);
  assert.equal(snapshotBody.hasMore, true);
  const earliest = snapshotBody.buckets[0].timeMs;
  assert.ok(earliest > startMs, 'snapshot should cover only the recent window');

  // Older history via WS returns the L2/MBO buckets before the snapshot window.
  ws.send(JSON.stringify({ type: 'heatmap-history', beforeMs: earliest, limitMs: 60000 }));
  await waitFor(() => messages.some((msg) => msg.type === 'heatmap-history'));
  const historyMsg = messages.find((msg) => msg.type === 'heatmap-history');
  assert.ok(historyMsg.buckets.length >= 1);
  assert.ok(
    historyMsg.buckets.some((bucket: any) =>
      bucket.trades.some((cell: any) => cell.price === 7000 && cell.sell >= 4),
    ),
    'history should include the initial L2 trade bucket',
  );
  assert.ok(
    historyMsg.buckets.some((bucket: any) =>
      bucket.flow.some((cell: any) => cell.price === 7000.25 && cell.askCycles >= 1),
    ),
    'history should include the MBO consumption/refill cycles',
  );
  assert.ok(historyMsg.buckets.some((bucket: any) => bucket.timeMs <= mboBucketTimes[0]));

  // Wide older-history pages can use coarser 5-second columns in one request.
  const wideHistory = (await (
    await fetch(`http://127.0.0.1:${port}/api/heatmap?beforeMs=${nowMs}&limitMs=120000&targetMs=5000`)
  ).json()) as any;
  assert.ok(wideHistory.buckets.length > 0);
  assert.ok(wideHistory.buckets.some((bucket: any) => bucket.durationMs === 5000));
  assert.ok(wideHistory.buckets.every((bucket: any) => bucket.durationMs <= 5000));
  assert.equal(wideHistory.historyMs, 120000);

  // 4. Stop and restart with a fresh provider: persisted buckets replay from disk.
  ws.terminate();
  ws = undefined;
  await instance.stop();
  const persistedFiles = fs.readdirSync(path.join(root, 'ESH7_CME'));
  assert.ok(persistedFiles.some((name) => name.endsWith('.ndjson.gz')));
  const provider2 = new MockHeatmapProvider(instrument);
  const instance2 = createApp({
    config: makeConfig(root),
    provider: provider2,
    logger: silent,
    now: () => nowMs,
    sleep: async () => undefined,
  });
  t.after(async () => {
    await instance2.stop();
  });
  await instance2.start();
  await sleep(20);
  const port2 = (instance2.httpServer.address() as AddressInfo).port;
  const replayBody = (await (
    await fetch(`http://127.0.0.1:${port2}/api/heatmap?fromMs=${startMs - 500}&toMs=${startMs + 2000}&targetMs=250`)
  ).json()) as any;
  assert.equal(replayBody.buckets.length, 8);
  assert.equal(replayBody.buckets[0].source, 'l2');
  assert.equal(replayBody.buckets[0].trades.find((cell: any) => cell.price === 7000)?.sell, 4);
  const replayFlow = replayBody.buckets[3].flow.find((cell: any) => cell.price === 7000.25);
  assert.equal(replayFlow.askCycles, 1);
  assert.equal(replayBody.buckets[4].levels.find((level: any) => level.price === 7000)?.bid, 30);
  assert.deepEqual(replayBody.buckets[5].trades, []);

  // 5. Instrument change resets the history namespace and notifies WS clients.
  const ws2 = new WebSocket(`ws://127.0.0.1:${port2}/ws`);
  const messages2: any[] = [];
  ws2.on('message', (data) => messages2.push(JSON.parse(String(data))));
  await new Promise<void>((resolve, reject) => {
    ws2.once('open', () => resolve());
    ws2.once('error', reject);
  });
  ws2.send(JSON.stringify({ type: 'heatmap-subscribe', historyMs: 60000 }));
  await waitFor(() => messages2.some((msg) => msg.type === 'heatmap-snapshot'));
  provider2.emit({
    type: 'instrument',
    instrument: { ...instrument, symbol: 'NQH7', displaySymbol: 'NQH7', tickSize: 0.25 },
  });
  await waitFor(() => messages2.some((msg) => msg.type === 'heatmap-reset') && messages2.filter((msg) => msg.type === 'heatmap-snapshot').length >= 2);
  const resetIndex = messages2.findIndex((msg) => msg.type === 'heatmap-reset');
  const snapshotsAfterReset = messages2.slice(resetIndex + 1).filter((msg) => msg.type === 'heatmap-snapshot');
  assert.ok(snapshotsAfterReset.length >= 1);
  assert.equal(snapshotsAfterReset[0].instrument.symbol, 'NQH7');
  assert.equal(snapshotsAfterReset[0].buckets.length, 0);
  assert.equal(snapshotsAfterReset[0].persistence.namespace, 'NQH7_CME');
  ws2.terminate();
});
