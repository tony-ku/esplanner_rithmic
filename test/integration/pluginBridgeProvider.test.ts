import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../../src/logging.js';
import { PluginBridgeProvider } from '../../src/providers/plugin/pluginBridgeProvider.js';
import type { ProviderEvent } from '../../src/providers/provider.js';
import { FakeBridge } from '../helpers/fakeBridge.js';

const silent = createLogger('silent');

async function waitFor(predicate: () => boolean, timeoutMs = 2000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeProvider(bridge: FakeBridge, token?: string): PluginBridgeProvider {
  return new PluginBridgeProvider({
    httpUrl: bridge.httpUrl,
    wsUrl: bridge.wsUrl,
    token: token ?? 'bridge-test-token',
    symbol: 'ESH7',
    exchange: 'CME',
    periodSec: 60,
    logger: silent,
    reconnectBaseMs: 25,
    reconnectMaxMs: 60,
    requestTimeoutMs: 1000,
  });
}

test('PluginBridgeProvider consumes canonical bridge events and history', async (t) => {
  const minuteStart = Math.floor(Date.now() / 60_000) * 60;
  const bridge = new FakeBridge({
    bars: {
      bars: [
        {
          time: minuteStart - 120,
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
        },
        {
          time: minuteStart - 60,
          open: 7001,
          high: 7003,
          low: 7000,
          close: 7002,
          volume: 120,
          trades: 6,
          buyVolume: 70,
          sellVolume: 50,
          status: 'official',
          source: 'rithmic-history',
        },
      ],
      complete: true,
      pages: 1,
    },
  });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
  });

  const provider = makeProvider(bridge);
  t.after(async () => {
    await provider.stop();
  });
  const events: ProviderEvent[] = [];
  provider.on((event) => events.push(event));

  const instrument = await provider.start();
  assert.equal(instrument.symbol, 'ESH7');
  assert.equal(instrument.tickSize, 0.25);
  assert.equal(instrument.source, 'plugin');
  assert.deepEqual(bridge.subscribeMessages[0], {
    type: 'subscribe',
    symbol: 'ESH7',
    exchange: 'CME',
    periodSec: 60,
  });

  await waitFor(() => events.some((e) => e.type === 'book' && e.book.state === 'synced'), 1000, 'bridge book');
  await waitFor(() => events.some((e) => e.type === 'trade' && e.trade.isSnapshot === true), 1000, 'bridge snapshot seed');
  await waitFor(() => events.some((e) => e.type === 'quote' && e.quote.bid?.price === 7002), 1000, 'bridge quote');
  assert.equal(provider.getStatus().state, 'live');

  const history = await provider.loadHistory({
    symbol: 'ESH7',
    exchange: 'CME',
    periodSec: 60,
    fromSec: minuteStart - 600,
    toSec: minuteStart,
  });
  assert.equal(history.complete, true);
  assert.deepEqual(history.bars.map((b) => b.time), [minuteStart - 120, minuteStart - 60]);
  assert.equal(bridge.barsRequests.length, 1);
  assert.equal(bridge.barsRequests[0].periodSec, '60');
  assert.equal(bridge.barsRequests[0].symbol, 'ESH7');

  bridge.push({
    type: 'trade',
    trade: {
      seq: 2,
      symbol: 'ESH7',
      exchange: 'CME',
      price: 7002.5,
      size: 3,
      aggressor: 'buy',
      eventTimeMs: minuteStart * 1000 + 500,
      gatewayTimeMs: minuteStart * 1000 + 500,
      cumulativeVolume: 1503,
    },
  });
  await waitFor(() => events.some((e) => e.type === 'trade' && !e.trade.isSnapshot), 1000, 'bridge live trade');
  const live = events.find((e) => e.type === 'trade' && !e.trade.isSnapshot);
  assert.ok(live && live.type === 'trade');
  assert.equal(live.trade.price, 7002.5);
  assert.equal(live.trade.size, 3);
  assert.equal(live.trade.cumulativeVolume, 1503);

  bridge.push({
    type: 'quote',
    quote: {
      symbol: 'ESH7',
      exchange: 'CME',
      bid: { price: 7002, size: 7, orders: 2 },
      ask: { price: 7002.5, size: 5, orders: 3 },
      timeMs: minuteStart * 1000 + 700,
    },
  });
  await waitFor(() => events.some((e) => e.type === 'quote' && e.quote.ask?.price === 7002.5), 1000, 'bridge quote update');

  bridge.push({
    type: 'book',
    book: {
      symbol: 'ESH7',
      exchange: 'CME',
      bids: [{ price: 7002, size: 9, orders: 3, implicitSize: 0 }],
      asks: [{ price: 7002.5, size: 5, orders: 3, implicitSize: 0 }],
      timeMs: minuteStart * 1000 + 800,
      state: 'synced',
    },
  });
  await waitFor(() => events.some((e) => e.type === 'book' && e.book.bids[0]?.size === 9), 1000, 'bridge book update');

  bridge.push({
    type: 'officialBar',
    bar: {
      time: minuteStart,
      open: 7001,
      high: 7010,
      low: 7000,
      close: 7005,
      volume: 500,
      trades: 20,
      buyVolume: 300,
      sellVolume: 200,
      status: 'official',
      source: 'rithmic-live',
    },
  });
  await waitFor(() => events.some((e) => e.type === 'officialBar'), 1000, 'bridge official bar');
  const official = events.find((e) => e.type === 'officialBar');
  assert.ok(official && official.type === 'officialBar');
  assert.equal(official.bar.volume, 500);
  assert.equal(official.bar.status, 'official');

  // Malformed event payloads are ignored without killing the stream.
  bridge.push({ type: 'trade', trade: { symbol: 'ESH7' } });
  bridge.push({
    type: 'trade',
    trade: {
      seq: 3,
      symbol: 'ESH7',
      exchange: 'CME',
      price: 7002.75,
      size: 1,
      aggressor: 'sell',
      eventTimeMs: minuteStart * 1000 + 900,
      gatewayTimeMs: minuteStart * 1000 + 900,
    },
  });
  await waitFor(() => events.some((e) => e.type === 'trade' && e.trade.price === 7002.75), 1000, 'trade after bad payload');

  const snapshot = provider.getSnapshot();
  assert.equal(snapshot.instrument?.symbol, 'ESH7');
  assert.equal(snapshot.lastTrade?.price, 7002.75);
  assert.equal(snapshot.book?.state, 'synced');

  await provider.stop();
  assert.equal(provider.getStatus().state, 'stopped');
  assert.equal(JSON.stringify(provider.getStatus()).includes('bridge-test-token'), false);
});

test('bridge history failure degrades status but live stream continues', async (t) => {
  const bridge = new FakeBridge({ bars: { status: 500 } });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
  });
  const provider = makeProvider(bridge);
  t.after(async () => {
    await provider.stop();
  });
  const events: ProviderEvent[] = [];
  provider.on((event) => events.push(event));
  await provider.start();
  const history = await provider.loadHistory({
    symbol: 'ESH7',
    exchange: 'CME',
    periodSec: 60,
    fromSec: 1000,
    toSec: 2000,
  });
  assert.equal(history.complete, false);
  assert.deepEqual(history.bars, []);
  assert.equal(provider.getStatus().state, 'degraded');
  assert.match(provider.getStatus().detail ?? '', /HTTP 500/);

  bridge.push({
    type: 'trade',
    trade: {
      seq: 5,
      symbol: 'ESH7',
      exchange: 'CME',
      price: 7004,
      size: 2,
      aggressor: 'buy',
      eventTimeMs: Date.now(),
      gatewayTimeMs: Date.now(),
    },
  });
  await waitFor(() => events.some((e) => e.type === 'trade' && e.trade.price === 7004), 1000, 'trade in degraded mode');
});

test('invalid bridge token fails non-retryably; transient plugin-not-connected recovers', async (t) => {
  const badBridge = new FakeBridge({ token: 'different-token' });
  await badBridge.start();
  t.after(async () => {
    await badBridge.close();
  });
  const badProvider = makeProvider(badBridge, 'wrong-token');
  await assert.rejects(
    badProvider.start(),
    (error: unknown) => (error as { code?: string }).code === 'BRIDGE_AUTH_FAILED',
  );
  assert.equal(badProvider.getStatus().state, 'auth_failed');
  await badProvider.stop();

  const bridge = new FakeBridge({ pluginConnected: false });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
  });
  const provider = makeProvider(bridge);
  t.after(async () => {
    await provider.stop();
  });
  const events: ProviderEvent[] = [];
  provider.on((event) => events.push(event));
  const startPromise = provider.start();
  await waitFor(() => events.some((e) => e.type === 'status' && e.status.state === 'reconnecting'), 1000, 'reconnecting retry');
  bridge.pluginConnected = true;
  const instrument = await startPromise;
  assert.equal(instrument.symbol, 'ESH7');
  await waitFor(() => provider.getStatus().state === 'live', 1000, 'recovered live');
  await provider.stop();

  // Stopping while start is retrying bridge health must reject promptly and leave no socket behind.
  bridge.pluginConnected = false;
  const stoppingProvider = makeProvider(bridge);
  const stoppingEvents: ProviderEvent[] = [];
  stoppingProvider.on((event) => stoppingEvents.push(event));
  const pendingStart = stoppingProvider.start();
  await waitFor(
    () => stoppingEvents.some((e) => e.type === 'status' && e.status.state === 'reconnecting'),
    1000,
    'retry before stop',
  );
  await stoppingProvider.stop();
  await assert.rejects(pendingStart, (error: unknown) => (error as { code?: string }).code === 'STOPPED');
  assert.equal(stoppingProvider.getStatus().state, 'stopped');
  assert.equal(bridge.clientCount, 0);
});

test('bridge WebSocket drop clears book/quote, re-subscribes and backfills gap bars', async (t) => {
  const minuteStart = Math.floor(Date.now() / 60_000) * 60;
  let barsCalls = 0;
  const bridge = new FakeBridge({
    bars: () => {
      barsCalls += 1;
      if (barsCalls === 1) {
        return {
          bars: [
            {
              time: minuteStart - 180, open: 7000, high: 7001, low: 6999, close: 7000.5,
              volume: 100, trades: 5, buyVolume: 50, sellVolume: 50, status: 'official', source: 'rithmic-history',
            },
            {
              time: minuteStart - 120, open: 7000.5, high: 7002, low: 7000, close: 7001,
              volume: 120, trades: 6, buyVolume: 60, sellVolume: 60, status: 'official', source: 'rithmic-history',
            },
          ],
          complete: true,
          pages: 1,
        };
      }
      return {
        bars: [
          {
            time: minuteStart - 60, open: 7001, high: 7003, low: 7000, close: 7002,
            volume: 130, trades: 7, buyVolume: 70, sellVolume: 60, status: 'official', source: 'rithmic-history',
          },
        ],
        complete: true,
        pages: 1,
      };
    },
  });
  await bridge.start();
  t.after(async () => {
    await bridge.close();
  });
  const provider = makeProvider(bridge);
  t.after(async () => {
    await provider.stop();
  });
  const events: ProviderEvent[] = [];
  provider.on((event) => events.push(event));
  await provider.start();
  const history = await provider.loadHistory({
    symbol: 'ESH7',
    exchange: 'CME',
    periodSec: 60,
    fromSec: minuteStart - 600,
    toSec: minuteStart,
  });
  assert.equal(history.complete, true);
  assert.equal(bridge.barsRequests.length, 1);
  await waitFor(() => events.some((e) => e.type === 'book' && e.book.state === 'synced'), 1000, 'initial bridge book');
  assert.equal(bridge.subscribeMessages.length, 1);

  bridge.dropClients();
  await waitFor(() => events.some((e) => e.type === 'book' && e.book.state === 'unavailable'), 1000, 'book reset');
  await waitFor(() => bridge.subscribeMessages.length >= 2, 2000, 'bridge resubscribe');
  await waitFor(() => provider.getStatus().state === 'live', 2000, 'bridge live after reconnect');
  await waitFor(() => events.filter((e) => e.type === 'book' && e.book.state === 'synced').length >= 2, 1000, 'new book image');
  await waitFor(() => bridge.barsRequests.length >= 2, 2000, 'bridge gap backfill');
  await waitFor(
    () => events.some((e) => e.type === 'officialBar' && e.bar.time === minuteStart - 60),
    1500,
    'gap official bar',
  );
  const gapRequest = bridge.barsRequests[1];
  assert.equal(gapRequest.fromSec, String(minuteStart - 60));
  assert.equal(provider.getStatus().historyAvailable, true);
  await provider.stop();
});
