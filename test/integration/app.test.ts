import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp, type AppInstance } from '../../src/app.js';
import type { AppConfig } from '../../src/config.js';
import { createLogger } from '../../src/logging.js';
import { RProtocolProvider } from '../../src/providers/rprotocol/rprotocolProvider.js';
import { FakeRithmicServer } from '../helpers/fakeRithmicServer.js';

const silent = createLogger('silent');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('full app: REST + browser WebSocket snapshot/state/bars, official bar override, UI assets, no secrets', async (t) => {
  const minuteStart = Math.floor(Date.now() / 60_000) * 60;
  const server = new FakeRithmicServer({
    historyFrames: (_request, id) => [
      {
        rq_handler_rp_code: ['0'],
        rp_code: [],
        user_msg: [id],
        symbol: 'ESH7',
        exchange: 'CME',
        type: 2,
        period: '1',
        marker: minuteStart - 60,
        num_trades: 5,
        volume: 100,
        bid_volume: 40,
        ask_volume: 60,
        open_price: 7000,
        high_price: 7002,
        low_price: 6999,
        close_price: 7001,
      },
      {
        rq_handler_rp_code: ['0'],
        rp_code: [],
        user_msg: [id],
        symbol: 'ESH7',
        exchange: 'CME',
        type: 2,
        period: '1',
        marker: minuteStart,
        num_trades: 6,
        volume: 120,
        bid_volume: 50,
        ask_volume: 70,
        open_price: 7001,
        high_price: 7003,
        low_price: 7000,
        close_price: 7002,
      },
      { rq_handler_rp_code: [], rp_code: ['0'], user_msg: [id] },
    ],
    onSubscribe: (_info, message) => {
      if (message.symbol !== 'ESH7') return;
      server.pushTicker('LastTrade', {
        symbol: 'ESH7',
        exchange: 'CME',
        presence_bits: 1 | 2 | 4 | 8 | 16,
        is_snapshot: true,
        trade_price: 7002,
        trade_size_64: 1,
        aggressor: 1,
        net_change: 5.5,
        percent_change: 0.08,
        volume: 1500,
        vwap: 7001.25,
        ssboe: minuteStart,
        usecs: 0,
      });
      server.pushTicker('BestBidOffer', {
        symbol: 'ESH7',
        exchange: 'CME',
        presence_bits: 7,
        is_snapshot: true,
        bid_price: 7002,
        bid_size_64: 5,
        bid_orders: 2,
        bid_implicit_size_64: 0,
        ask_price: 7002.25,
        ask_size_64: 4,
        ask_orders: 1,
        ask_implicit_size_64: 0,
        lean_price: 7002.1,
        ssboe: minuteStart,
        usecs: 100_000,
      });
      server.pushTicker('OrderBook', {
        symbol: 'ESH7',
        exchange: 'CME',
        presence_bits: 3,
        update_type: 3,
        bid_price: [7001.75, 7002],
        bid_size_64: [3, 5],
        bid_orders: [1, 2],
        impl_bid_size_64: [0, 0],
        ask_price: [7002.25, 7002.5],
        ask_size_64: [4, 6],
        ask_orders: [1, 2],
        impl_ask_size_64: [0, 0],
        ssboe: minuteStart,
        usecs: 150_000,
      });
    },
  });
  await server.start();

  const provider = new RProtocolProvider({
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
    historyWaitMs: 800,
    historyPageLimit: 10,
  });
  const config: AppConfig = {
    host: '127.0.0.1',
    port: 0,
    provider: 'rprotocol',
    logLevel: 'silent',
    barPeriodSec: 60,
    historyHours: 0.1,
    uiPushHz: 20,
    topBookLevels: 2,
    maxBars: 5000,
  };
  const instance: AppInstance = createApp({ config, provider, logger: silent });
  let browserWs: WebSocket | undefined;

  t.after(async () => {
    try {
      browserWs?.terminate();
    } catch {
      // ignore
    }
    await instance.stop();
    await server.close();
  });

  await instance.start();
  const port = (instance.httpServer.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  // Wait for market service to finish history + reach live.
  let health: any;
  const pollDeadline = Date.now() + 3000;
  while (Date.now() < pollDeadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      health = await response.json();
      if (health.state === 'live') break;
    } catch {
      // server may still be binding
    }
    await sleep(20);
  }
  assert.equal(health?.state, 'live');
  assert.equal(health.provider, 'rprotocol');
  assert.equal(health.instrument.symbol, 'ESH7');
  assert.equal(health.status.historyAvailable, true);

  // Static files are served locally without a CDN requirement.
  const indexHtml = await fetch(`${base}/`);
  assert.equal(indexHtml.status, 200);
  const html = await indexHtml.text();
  assert.match(html, /Rithmic Live Chart/);
  assert.match(html, /\/vendor\/lightweight-charts\.standalone\.production\.js/);
  assert.equal(html.includes('unpkg.com'), false);
  const vendor = await fetch(`${base}/vendor/lightweight-charts.standalone.production.js`);
  assert.equal(vendor.status, 200);
  const appJs = await fetch(`${base}/app.js`);
  assert.equal(appJs.status, 200);
  const coreJs = await fetch(`${base}/chart-core.js`);
  assert.equal(coreJs.status, 200);
  assert.equal((await coreJs.text()).includes('test-pass'), false);

  // REST snapshot/book/config/health must never leak credentials.
  const snapshotResponse = await fetch(`${base}/api/snapshot`);
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshot.bars.length, 2);
  assert.deepEqual(snapshot.bars.map((b: any) => b.time), [minuteStart - 120, minuteStart - 60]);
  assert.equal(snapshot.bars[0].status, 'official');
  assert.equal(snapshot.lastTrade.price, 7002);
  assert.equal(snapshot.lastTrade.isSnapshot, true);
  assert.equal(snapshot.quote.bid.price, 7002);
  assert.equal(snapshot.quote.ask.price, 7002.25);
  assert.equal(snapshot.book.bids.length, 2);
  assert.equal(snapshot.instrument.tickSize, 0.25);
  assert.equal(snapshot.barPeriod, 60);

  const bookResponse = await fetch(`${base}/api/book?depth=1`);
  const bookJson = await bookResponse.json();
  assert.equal(bookJson.book.bids.length, 1);
  assert.equal(bookJson.book.asks.length, 1);
  assert.equal(bookJson.book.bids[0].price, 7002);
  assert.equal(bookJson.book.asks[0].price, 7002.25);

  const configResponse = await fetch(`${base}/api/config`);
  const publicConfig = await configResponse.json();
  assert.deepEqual(publicConfig, { provider: 'rprotocol', barPeriodSec: 60, pushHz: 20, symbol: 'ESH7', exchange: 'CME' });

  const restText = JSON.stringify({
    health,
    snapshot,
    bookJson,
    publicConfig,
  });
  assert.equal(restText.includes('test-pass'), false);
  assert.equal(restText.includes('test-user'), false);

  // Browser WebSocket gets an immediate full snapshot.
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  browserWs = new WebSocket(wsUrl);
  const wsMessages: any[] = [];
  browserWs.on('message', (data) => {
    try {
      wsMessages.push(JSON.parse(String(data)));
    } catch {
      // ignore
    }
  });
  await new Promise<void>((resolve, reject) => {
    browserWs?.once('open', () => resolve());
    browserWs?.once('error', reject);
  });
  const waitWs = (predicate: (message: any) => boolean, label: string, timeoutMs = 1500) =>
    new Promise<any>((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const found = wsMessages.find(predicate);
        if (found) {
          clearInterval(timer);
          resolve(found);
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          reject(new Error(`Timed out waiting for WS ${label}`));
        }
      }, 10);
    });

  const initial = await waitWs((m) => m.type === 'snapshot', 'initial snapshot');
  assert.equal(initial.snapshot.bars.length, 2);
  assert.equal(initial.snapshot.instrument.symbol, 'ESH7');
  assert.equal(initial.snapshot.status.state, 'live');
  assert.equal(initial.snapshot.book.bids.length, 2, 'snapshot uses configured topBookLevels');
  assert.equal(Number.isInteger(initial.snapshot.seq), true);

  // Ping/pong.
  browserWs.send(JSON.stringify({ type: 'ping' }));
  const pong = await waitWs((m) => m.type === 'pong', 'pong');
  assert.equal(typeof pong.serverTime, 'number');

  // Live trade builds the current live bar and updates state.
  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 2 | 4 | 8,
    trade_price: 7002.5,
    trade_size_64: 3,
    aggressor: 1,
    net_change: 6,
    percent_change: 0.09,
    volume: 1503,
    ssboe: minuteStart,
    usecs: 500_000,
  });
  const liveState = await waitWs(
    (m) => m.type === 'state' && m.state.lastTrade?.price === 7002.5 && m.state.lastTrade?.isSnapshot !== true,
    'live state',
  );
  assert.equal(liveState.state.instrument.symbol, 'ESH7');
  assert.equal(liveState.state.quote.bid.price, 7002);
  assert.equal(liveState.state.book.bids.length, 2);
  const liveBarMessage = await waitWs(
    (m) => m.type === 'bars' && m.bars.some((b: any) => b.time === minuteStart && b.volume === 3),
    'live bar upsert',
  );
  const liveBar = liveBarMessage.bars.find((b: any) => b.time === minuteStart);
  assert.equal(liveBar.open, 7002.5);
  assert.equal(liveBar.high, 7002.5);
  assert.equal(liveBar.low, 7002.5);
  assert.equal(liveBar.close, 7002.5);
  assert.equal(liveBar.status, 'live');
  assert.equal(liveBar.source, 'ticks');

  // Official TimeBar for the current minute replaces the tick-aggregated bar.
  server.pushHistory('TimeBar', {
    symbol: 'ESH7',
    exchange: 'CME',
    type: 2,
    period: '1',
    marker: minuteStart + 60,
    num_trades: 20,
    volume: 500,
    bid_volume: 200,
    ask_volume: 300,
    open_price: 7001,
    high_price: 7010,
    low_price: 7000,
    close_price: 7005,
  });
  const officialBarMessage = await waitWs(
    (m) => m.type === 'bars' && m.bars.some((b: any) => b.time === minuteStart && b.volume === 500 && b.status === 'official'),
    'official bar override',
  );
  const officialBar = officialBarMessage.bars.find((b: any) => b.time === minuteStart);
  assert.equal(officialBar.close, 7005);
  assert.equal(officialBar.source, 'rithmic-live');
  assert.equal(officialBar.trades, 20);
  assert.equal(officialBar.buyVolume, 300);
  assert.equal(officialBar.sellVolume, 200);

  // A later tick in the finalized bucket updates last trade state but must not add bar volume.
  const stateCountBefore = wsMessages.filter((m) => m.type === 'state').length;
  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 8,
    trade_price: 7099,
    trade_size_64: 50,
    aggressor: 1,
    volume: 1553,
    ssboe: minuteStart,
    usecs: 1_100_000,
  });
  await waitWs(
    (m) => m.type === 'state' && m.state.lastTrade?.price === 7099,
    'late tick state',
  );
  await sleep(120);
  const barUpdatesForMinute = wsMessages
    .filter((m) => m.type === 'bars')
    .flatMap((m) => m.bars)
    .filter((b: any) => b.time === minuteStart);
  const lastBar = barUpdatesForMinute[barUpdatesForMinute.length - 1];
  assert.equal(lastBar.volume, 500, 'official bar volume must not be incremented by late ticks');
  assert.equal(lastBar.close, 7005);
  assert.equal(lastBar.status, 'official');
  assert.ok(wsMessages.filter((m) => m.type === 'state').length > stateCountBefore);
  const finalState = [...wsMessages].reverse().find((m) => m.type === 'state');
  assert.equal(finalState.state.lastTrade.price, 7099);
  assert.equal(finalState.state.lastTrade.cumulativeVolume, 1553);
  assert.equal(finalState.state.status.state, 'live');

  // Monotonic sequence numbers across streamed WS events.
  const seqs = wsMessages.filter((m) => Number.isInteger(m.seq)).map((m) => m.seq);
  for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] > seqs[i - 1], `seq ${seqs[i]} > ${seqs[i - 1]}`);

  browserWs.close();
});
