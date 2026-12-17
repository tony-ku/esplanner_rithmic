import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { MarketState } from '../../src/domain/marketState.js';
import { createLogger } from '../../src/logging.js';
import type { MarketService, ServiceEvent, ServiceListener } from '../../src/market/marketService.js';
import { UiHub } from '../../src/market/uiHub.js';

const silent = createLogger('silent');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeBar(time: number, close: number, volume: number, status: 'live' | 'official' = 'live') {
  return {
    time,
    open: 7000,
    high: Math.max(7000, close),
    low: Math.min(7000, close),
    close,
    volume,
    trades: volume,
    buyVolume: volume,
    sellVolume: 0,
    status,
    source: status === 'official' ? 'rithmic-live' : 'ticks',
  } as const;
}

test('UiHub coalesces bursts, chunks bar batches, and resynchronizes a slow client with a snapshot', async (t) => {
  const state = new MarketState({ provider: 'rprotocol', periodSec: 60, topBookLevels: 2 });
  state.setInstrument({
    symbol: 'ESH7',
    exchange: 'CME',
    displaySymbol: 'ESH7',
    tickSize: 0.25,
    pricePrecision: 2,
    source: 'rprotocol',
  });
  state.setStatus({ provider: 'rprotocol', state: 'live', plants: { ticker: 'ready', history: 'ready' } });

  const listeners = new Set<ServiceListener>();
  const fakeService = {
    on(listener: ServiceListener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as MarketService;
  const emit = (event: ServiceEvent) => {
    for (const listener of [...listeners]) listener(event);
  };

  const httpServer = http.createServer();
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  const hub = new UiHub(state, fakeService, {
    pushHz: 20,
    topBookLevels: 2,
    highWaterBytes: 64,
    lowWaterBytes: 32,
    maxBarsPerMessage: 2,
    logger: silent,
  });
  hub.attach(wss);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;

  const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const messages: any[] = [];
  client.on('message', (data) => messages.push(JSON.parse(String(data))));

  t.after(async () => {
    try {
      client.terminate();
    } catch {
      // ignore
    }
    hub.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
    });
  });

  await waitFor(() => messages.some((m) => m.type === 'snapshot'), 1000, 'initial snapshot');
  const initial = messages.find((m) => m.type === 'snapshot');
  assert.equal(initial.snapshot.instrument.symbol, 'ESH7');
  assert.equal(initial.snapshot.book, undefined);
  const initialSeq = initial.snapshot.seq;

  // Burst of 30 updates in one synchronous turn must coalesce into one state + one bar.
  messages.length = 0;
  const minuteStart = 1_790_000_040;
  state.applyTrade({
    seq: 1,
    symbol: 'ESH7',
    exchange: 'CME',
    price: 7000.5,
    size: 1,
    aggressor: 'buy',
    eventTimeMs: minuteStart * 1000 + 500,
    gatewayTimeMs: minuteStart * 1000 + 500,
  });
  for (let i = 1; i <= 30; i += 1) {
    emit({ type: 'bar', bar: makeBar(minuteStart, 7000 + i / 100, i) });
    emit({ type: 'state' });
  }
  await sleep(120);
  const barsMessages = messages.filter((m) => m.type === 'bars');
  const stateMessages = messages.filter((m) => m.type === 'state');
  assert.equal(barsMessages.length, 1, 'same-bucket updates coalesce into one bars message');
  assert.equal(barsMessages[0].bars.length, 1);
  assert.equal(barsMessages[0].bars[0].volume, 30, 'latest bar wins');
  assert.equal(barsMessages[0].bars[0].close, 7000.3);
  assert.equal(stateMessages.length, 1, 'state changes coalesce to the configured push rate');
  assert.equal(stateMessages[0].state.lastTrade.price, 7000.5);
  assert.equal(stateMessages[0].state.barPeriod, 60);
  assert.ok(stateMessages[0].state.seq > initialSeq, `state seq ${stateMessages[0].state.seq} should exceed snapshot seq ${initialSeq}`);

  // Five distinct bars are chunked into 2 + 2 + 1 messages, sorted ascending.
  messages.length = 0;
  for (let i = 1; i <= 5; i += 1) {
    emit({ type: 'bar', bar: makeBar(minuteStart + i * 60, 7000 + i, 10 + i, 'official') });
  }
  await sleep(100);
  const chunked = messages.filter((m) => m.type === 'bars');
  assert.deepEqual(chunked.map((m) => m.bars.length), [2, 2, 1]);
  const allTimes = chunked.flatMap((m) => m.bars.map((b: any) => b.time));
  assert.deepEqual(allTimes, [1, 2, 3, 4, 5].map((i) => minuteStart + i * 60));

  // Slow client: simulate a full send buffer, verify incremental updates are skipped,
  // then verify a fresh snapshot is sent once the buffer drains.
  const serverClient = [...(hub as unknown as { clients: Map<WebSocket, { needsSnapshot: boolean }> }).clients.values()][0];
  assert.ok(serverClient);
  let simulatedBufferedAmount = 500;
  Object.defineProperty(serverClient.ws, 'bufferedAmount', {
    configurable: true,
    get: () => simulatedBufferedAmount,
  });

  await sleep(80);
  messages.length = 0;
  emit({ type: 'state' });
  await sleep(100);
  assert.equal(messages.filter((m) => m.type === 'state').length, 0, 'slow client receives no incremental state');
  assert.equal(serverClient.needsSnapshot, true);

  // At the same time another (normal) client still receives incremental updates.
  const fastClient = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const fastMessages: any[] = [];
  fastClient.on('message', (data) => fastMessages.push(JSON.parse(String(data))));
  await new Promise<void>((resolve, reject) => {
    fastClient.once('open', () => resolve());
    fastClient.once('error', reject);
  });
  await waitFor(() => fastMessages.some((m) => m.type === 'snapshot'), 1000, 'fast snapshot');
  fastMessages.length = 0;
  emit({ type: 'state' });
  await sleep(100);
  assert.ok(fastMessages.some((m) => m.type === 'state'), 'fast client still receives state');
  fastClient.terminate();

  simulatedBufferedAmount = 0;
  await waitFor(() => messages.some((m) => m.type === 'snapshot'), 1000, 'slow client resync snapshot');
  assert.equal(serverClient.needsSnapshot, false);
  assert.equal(serverClient.ws.bufferedAmount, 0);
  const resync = messages.find((m) => m.type === 'snapshot');
  assert.equal(resync.snapshot.instrument.symbol, 'ESH7');
  assert.ok(resync.snapshot.seq > stateMessages[0].state.seq);
});
