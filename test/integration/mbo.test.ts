import test from 'node:test';
import assert from 'node:assert/strict';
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
  VolumeProfileRequest,
  VolumeProfileSlice,
} from '../../src/providers/provider.js';
import { RProtocolProvider } from '../../src/providers/rprotocol/rprotocolProvider.js';
import type { Instrument } from '../../src/domain/types.js';
import { FakeRithmicServer } from '../helpers/fakeRithmicServer.js';

const silent = createLogger('silent');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeMboProvider(server: FakeRithmicServer): RProtocolProvider {
  return new RProtocolProvider({
    wsUrl: server.url,
    systemName: 'Rithmic Test',
    user: 'test-user',
    password: 'test-pass',
    symbolMode: 'explicit',
    symbol: 'ESH7',
    exchange: 'CME',
    historyHours: 0.1,
    periodSec: 60,
    logger: silent,
    reconnectBaseMs: 30,
    reconnectMaxMs: 80,
    requestTimeoutMs: 1000,
    stableResetMs: 10000,
    historyWaitMs: 800,
    mboEnabled: true,
  });
}

test('R|Protocol provider subscribes to MBO, buffers updates during snapshot and streams live deltas', async (t) => {
  const snapshotFrames = (request: Record<string, unknown>, id: string) => {
    // Push an update while the snapshot stream is in progress (before terminal).
    server.pushTicker('DepthByOrder', {
      symbol: 'ESH7',
      exchange: 'CME',
      sequence_number: 11,
      update_type: [1],
      transaction_type: [2],
      depth_price: [7000.5],
      depth_size_64: [6],
      depth_order_priority: [5],
      exchange_order_id: ['a-live'],
      ssboe: 1_790_000_000,
      usecs: 0,
    });
    assert.equal(request.symbol, 'ESH7');
    const common = {
      symbol: 'ESH7',
      exchange: 'CME',
      sequence_number: 10,
      user_msg: [id],
    };
    return [
      {
        ...common,
        rq_handler_rp_code: ['0'],
        rp_code: [],
        depth_side: 1,
        depth_price: 7000,
        depth_size_64: [10],
        depth_order_priority: [1],
        exchange_order_id: ['b-1'],
      },
      {
        ...common,
        rq_handler_rp_code: ['0'],
        rp_code: [],
        depth_side: 2,
        depth_price: 7000.25,
        depth_size_64: [4],
        depth_order_priority: [2],
        exchange_order_id: ['a-1'],
      },
      {
        ...common,
        rq_handler_rp_code: [],
        rp_code: ['0'],
      },
    ];
  };
  const server = new FakeRithmicServer({ dboSnapshotFrames: snapshotFrames });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeMboProvider(server);
  t.after(async () => {
    await provider.stop();
  });
  const events: ProviderEvent[] = [];
  provider.on((event) => events.push(event));
  await provider.start();
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (events.some((event) => event.type === 'mboStatus' && event.status.state === 'synced')) break;
    await sleep(10);
  }
  assert.ok(events.some((event) => event.type === 'mboStatus' && event.status.state === 'synced'));
  const snapshotEvent = events.find((event) => event.type === 'mboSnapshot');
  assert.ok(snapshotEvent && snapshotEvent.type === 'mboSnapshot');
  assert.equal(snapshotEvent.frames.length, 2);
  assert.equal(snapshotEvent.sequence, '11');
  assert.equal(snapshotEvent.updates.length, 1);
  assert.equal(snapshotEvent.updates[0].orderId, 'a-live');
  assert.ok(server.received.some((msg) => msg.templateId === 117 && msg.message?.request === 1));
  assert.ok(server.received.some((msg) => msg.templateId === 115));
  assert.equal(server.received.some((msg) => msg.templateId === 117 && msg.message?.depth_price !== undefined), false);

  // Live delta after snapshot.
  server.pushTicker('DepthByOrder', {
    symbol: 'ESH7',
    exchange: 'CME',
    sequence_number: 12,
    update_type: [1],
    transaction_type: [1],
    depth_price: [7001],
    depth_size_64: [2],
    depth_order_priority: [3],
    exchange_order_id: ['b-live'],
    ssboe: 1_790_000_001,
    usecs: 0,
  });
  const liveDeadline = Date.now() + 1000;
  while (Date.now() < liveDeadline) {
    if (events.some((event) => event.type === 'mboUpdate')) break;
    await sleep(10);
  }
  const updateEvent = events.find((event) => event.type === 'mboUpdate');
  assert.ok(updateEvent && updateEvent.type === 'mboUpdate');
  assert.equal(updateEvent.updates[0].orderId, 'b-live');
  assert.equal(updateEvent.sequence, '12');

  // Stale/duplicate sequence is ignored.
  const updatesBefore = events.filter((event) => event.type === 'mboUpdate').length;
  server.pushTicker('DepthByOrder', {
    symbol: 'ESH7',
    exchange: 'CME',
    sequence_number: 12,
    update_type: [3],
    transaction_type: [1],
    depth_price: [7001],
    depth_size_64: [0],
    depth_order_priority: [3],
    exchange_order_id: ['b-live'],
    ssboe: 1_790_000_001,
    usecs: 1000,
  });
  await sleep(50);
  assert.equal(events.filter((event) => event.type === 'mboUpdate').length, updatesBefore);
});

test('R|Protocol provider reports MBO unavailable on entitlement denial without affecting streams', async (t) => {
  const server = new FakeRithmicServer({ mboSubscribeRpCode: ['13', 'no dbo entitlement'] });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeMboProvider(server);
  t.after(async () => {
    await provider.stop();
  });
  const events: ProviderEvent[] = [];
  provider.on((event) => events.push(event));
  await provider.start();
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if (events.some((event) => event.type === 'mboStatus' && event.status.state === 'unavailable')) break;
    await sleep(10);
  }
  const status = events.find((event) => event.type === 'mboStatus' && event.status.state === 'unavailable');
  assert.ok(status && status.type === 'mboStatus');
  assert.ok(status.status.detail && status.status.detail.length > 0);
  assert.equal(provider.getStatus().plants.ticker, 'ready');
});

class MockMboProvider implements MarketDataProvider {
  readonly kind = 'rprotocol' as const;
  private readonly bus = new ProviderEventBus();
  async start(): Promise<Instrument> {
    return {
      symbol: 'ESH7',
      exchange: 'CME',
      displaySymbol: 'ESH7',
      tickSize: 0.25,
      pricePrecision: 2,
      source: 'rprotocol',
    };
  }
  async stop(): Promise<void> {}
  async loadHistory(_request: HistoryRequest): Promise<HistoryResult> {
    return { bars: [], complete: true, pages: 0 };
  }
  async loadVolumeProfile(request: VolumeProfileRequest): Promise<VolumeProfileSlice> {
    return {
      symbol: request.symbol,
      exchange: request.exchange,
      fromSec: request.fromSec,
      toSec: request.toSec,
      levels: [],
      buckets: [],
      complete: true,
      source: 'rithmic-profile',
      pages: 1,
    };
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

test('app exposes /api/mbo, health MBO status and WS mbo-subscribe snapshots/deltas', async (t) => {
  const provider = new MockMboProvider();
  const config: AppConfig = {
    host: '127.0.0.1',
    port: 0,
    provider: 'rprotocol',
    logLevel: 'silent',
    barPeriodSec: 60,
    historyHours: 0.1,
    uiPushHz: 20,
    topBookLevels: 5,
    maxBars: 5000,
    mboEnabled: true,
  };
  const instance = createApp({
    config,
    provider,
    logger: silent,
    now: () => Date.UTC(2026, 11, 16, 16, 5, 0),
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
  });
  await instance.start();
  await sleep(50);
  provider.emit({
    type: 'mboSnapshot',
    symbol: 'ESH7',
    exchange: 'CME',
    sequence: '50',
    frames: [
      {
        side: 'buy',
        price: 7000,
        orders: [
          { orderId: 'b1', size: 10, priority: '1' },
          { orderId: 'b2', size: 4, priority: '2' },
        ],
      },
      { side: 'sell', price: 7000.25, orders: [{ orderId: 'a1', size: 6, priority: '3' }] },
    ],
    updates: [],
    timeMs: 1000,
  });
  provider.emit({
    type: 'mboStatus',
    status: { state: 'synced', symbol: 'ESH7', exchange: 'CME', sequence: '50', ordersCount: 3, lastUpdateMs: 1000 },
  });
  const port = (instance.httpServer.address() as AddressInfo).port;
  const deadline = Date.now() + 1000;
  let health: any = null;
  while (Date.now() < deadline) {
    health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    if (health.mbo?.state === 'synced') break;
    await sleep(10);
  }
  assert.equal(health.mbo.state, 'synced');
  assert.equal(health.mbo.ordersCount, 3);
  const mboBody = (await (await fetch(`http://127.0.0.1:${port}/api/mbo?levels=5`)).json()) as any;
  assert.equal(mboBody.mbo.state, 'synced');
  assert.equal(mboBody.mbo.bids.length, 1);
  assert.equal(mboBody.mbo.bids[0].size, 14);
  assert.equal(mboBody.mbo.bids[0].orders[0].orderId, 'b1');
  assert.equal(mboBody.mbo.asks[0].price, 7000.25);
  const cappedBody = (await (await fetch(`http://127.0.0.1:${port}/api/mbo?levels=5&orders=1`)).json()) as any;
  assert.equal(cappedBody.mbo.bids[0].orderCount, 2);
  assert.equal(cappedBody.mbo.bids[0].size, 14);
  assert.equal(cappedBody.mbo.bids[0].orders.length, 1);
  assert.equal(cappedBody.mbo.bids[0].orders[0].orderId, 'b1');
  assert.equal(cappedBody.mbo.bids[0].ordersTruncated, true);
  assert.deepEqual(
    cappedBody.mbo.bids[0].largestOrders.map((order: any) => order.size),
    [10, 4],
  );

  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const messages: any[] = [];
  ws.on('message', (data) => messages.push(JSON.parse(String(data))));
  await new Promise<void>((resolve, reject) => {
    ws?.once('open', () => resolve());
    ws?.once('error', reject);
  });
  await sleep(30);
  ws.send(JSON.stringify({ type: 'mbo-subscribe', levels: 5 }));
  const snapDeadline = Date.now() + 1000;
  while (Date.now() < snapDeadline) {
    if (messages.some((msg) => msg.type === 'mbo-snapshot')) break;
    await sleep(10);
  }
  const snapshotMsg = messages.find((msg) => msg.type === 'mbo-snapshot');
  assert.ok(snapshotMsg);
  assert.equal(snapshotMsg.mbo.bids[0].size, 14);
  provider.emit({
    type: 'mboUpdate',
    sequence: '51',
    timeMs: 2000,
    updates: [{ updateType: 'delete', side: 'sell', price: 7000.25, size: 6, priority: '3', orderId: 'a1' }],
  });
  const updateDeadline = Date.now() + 1000;
  while (Date.now() < updateDeadline) {
    if (messages.some((msg) => msg.type === 'mbo' && msg.mbo?.sequence === '51')) break;
    await sleep(10);
  }
  const updateMsg = messages.find((msg) => msg.type === 'mbo' && msg.mbo?.sequence === '51');
  assert.ok(updateMsg);
  assert.equal(updateMsg.mbo.asks.length, 0);
  assert.equal(updateMsg.mbo.ordersCount, 2);
  assert.equal(updateMsg.mbo.sequence, '51');

  // Footprint subscribers receive server-aggregated MBO activity buckets.
  ws.send(JSON.stringify({ type: 'footprint-subscribe', rotationTicks: 4, source: 'rotation' }));
  await sleep(30);
  const tradeMs = Date.UTC(2026, 11, 16, 16, 4, 59, 0);
  provider.emit({
    type: 'trade',
    trade: {
      seq: 1,
      symbol: 'ESH7',
      exchange: 'CME',
      price: 7000,
      size: 5,
      aggressor: 'sell',
      eventTimeMs: tradeMs,
      gatewayTimeMs: tradeMs,
    },
  });
  provider.emit({
    type: 'mboUpdate',
    sequence: '52',
    timeMs: tradeMs + 100,
    updates: [{ updateType: 'delete', side: 'buy', price: 7000, size: 0, priority: '1', orderId: 'b1' }],
  });
  const activityDeadline = Date.now() + 1500;
  while (Date.now() < activityDeadline) {
    if (messages.some((msg) => msg.type === 'mbo-activity')) break;
    await sleep(10);
  }
  const activityMsg = messages.find((msg) => msg.type === 'mbo-activity');
  assert.ok(activityMsg);
  const bucket = activityMsg.buckets.find((entry: any) => entry.time === Math.floor(tradeMs / 1000));
  assert.ok(bucket);
  const cell = bucket.levels.find((entry: any) => entry.price === 7000);
  assert.ok(cell);
  assert.equal(cell.bidConsumedSize, 5);
  assert.equal(cell.bidPulledSize, 5);
  assert.equal(cell.sellVolume, 5);

  const activityBody = (await (
    await fetch(
      `http://127.0.0.1:${port}/api/mbo-activity?fromSec=${Math.floor(tradeMs / 1000)}&toSec=${Math.floor(tradeMs / 1000)}`,
    )
  ).json()) as any;
  assert.equal(activityBody.buckets.length, 1);
  assert.equal(activityBody.buckets[0].levels[0].price, 7000);
  assert.equal(activityBody.mbo.state, 'synced');

  const mboBodyAfter = (await (await fetch(`http://127.0.0.1:${port}/api/mbo?levels=5`)).json()) as any;
  const bidLevel = mboBodyAfter.mbo.bids.find((level: any) => level.price === 7000);
  assert.ok(bidLevel);
  assert.equal(bidLevel.activity.consumedSize, 5);
  assert.equal(bidLevel.activity.pulledSize, 5);
  assert.equal(bidLevel.activity.sellVolume, 5);
  assert.equal(bidLevel.activity.lastEventType, 'consume');

  // mbo-unsubscribe stops incremental MBO pushes for this client.
  ws.send(JSON.stringify({ type: 'mbo-unsubscribe' }));
  await sleep(40);
  provider.emit({
    type: 'mboUpdate',
    sequence: '53',
    timeMs: tradeMs + 200,
    updates: [{ updateType: 'new', side: 'buy', price: 7000, size: 1, priority: '9', orderId: 'b-after-unsub' }],
  });
  await sleep(150);
  assert.equal(messages.some((msg) => msg.type === 'mbo' && msg.mbo?.sequence === '53'), false);
});


