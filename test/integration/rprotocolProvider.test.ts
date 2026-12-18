import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../../src/logging.js';
import { RProtocolProvider, type RProtocolProviderOptions } from '../../src/providers/rprotocol/rprotocolProvider.js';
import type { ProviderEvent } from '../../src/providers/provider.js';
import { FakeRithmicServer, type FakeConnectionInfo } from '../helpers/fakeRithmicServer.js';

const silent = createLogger('silent');

async function waitFor(predicate: () => boolean, timeoutMs = 2000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeProvider(server: FakeRithmicServer, overrides: Partial<RProtocolProviderOptions> = {}): RProtocolProvider {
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
    historyPageLimit: 2,
    historyMaxPages: 5,
    ...overrides,
  });
}

function tradeSnapshotPayload(baseSec: number) {
  return {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 2 | 4 | 8 | 16,
    clear_bits: 0,
    is_snapshot: true,
    trade_price: 7002,
    trade_size_64: 1,
    aggressor: 1,
    net_change: 5.5,
    percent_change: 0.08,
    volume: 1500,
    vwap: 7001.25,
    ssboe: baseSec,
    usecs: 0,
  };
}

function quoteSnapshotPayload(baseSec: number) {
  return {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 2 | 4,
    clear_bits: 0,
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
    ssboe: baseSec,
    usecs: 100_000,
  };
}

function bookImagePayload(baseSec: number) {
  return {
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
    ssboe: baseSec,
    usecs: 150_000,
  };
}

function pushInitialSnapshots(server: FakeRithmicServer, baseSec: number): void {
  server.pushTicker('LastTrade', tradeSnapshotPayload(baseSec));
  server.pushTicker('BestBidOffer', quoteSnapshotPayload(baseSec));
  server.pushTicker('OrderBook', bookImagePayload(baseSec));
}

function historyFrame(marker: number, open: number, close: number, volume: number) {
  return {
    rq_handler_rp_code: ['0'],
    rp_code: [],
    symbol: 'ESH7',
    exchange: 'CME',
    type: 2,
    period: '1',
    marker,
    num_trades: 5,
    volume,
    bid_volume: 40,
    ask_volume: 60,
    open_price: open,
    high_price: Math.max(open, close) + 1,
    low_price: Math.min(open, close) - 1,
    close_price: close,
  };
}

function defaultHistoryFrames(minuteStart: number, requestId: string) {
  return [
    { ...historyFrame(minuteStart - 60, 7000, 7001, 100), user_msg: [requestId] },
    { ...historyFrame(minuteStart, 7001, 7002, 120), user_msg: [requestId] },
    { rq_handler_rp_code: [], rp_code: ['0'], user_msg: [requestId] },
  ];
}

test('R|Protocol provider streams trades/quotes/book, loads history and reconciles live bars', async (t) => {
  const minuteStart = Math.floor(Date.now() / 60_000) * 60;
  const server = new FakeRithmicServer({
    historyFrames: (request, id) => defaultHistoryFrames(minuteStart, id),
    onSubscribe: (_info, message) => {
      if (message.symbol === 'ESH7') pushInitialSnapshots(server, minuteStart);
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });

  const provider = makeProvider(server);
  const events: ProviderEvent[] = [];
  provider.on((event) => events.push(event));

  const instrument = await provider.start();
  assert.equal(instrument.symbol, 'ESH7');
  assert.equal(instrument.exchange, 'CME');
  assert.equal(instrument.tickSize, 0.25);
  assert.equal(instrument.pricePrecision, 2);
  assert.equal(instrument.tickValue, 12.5);

  // Ticker subscription requested all three feeds with aggregated_quotes=false.
  const login = server.received.find((m) => m.templateId === 10 && m.info.infraType === 1);
  assert.equal(login?.message?.aggregated_quotes, false);
  assert.equal(login?.message?.template_version, '5.55');
  const subscribe = server.received.find((m) => m.templateId === 100 && m.info.infraType === 1);
  assert.equal(subscribe?.message?.update_bits, 7);
  assert.equal(subscribe?.message?.request, 1);

  await waitFor(() => events.some((e) => e.type === 'book' && e.book.state === 'synced'), 1000, 'book image');
  await waitFor(() => events.some((e) => e.type === 'quote' && e.quote.bid?.price === 7002), 1000, 'initial quote');
  await waitFor(() => events.some((e) => e.type === 'trade' && e.trade.isSnapshot === true), 1000, 'snapshot seed');

  // History Plant: live 1-minute bar subscription and replay with close->open time conversion.
  await waitFor(() => (server.historyInfo?.timeBarRequests.length ?? 0) > 0, 1000, 'live bar subscription');
  assert.deepEqual(server.historyInfo?.timeBarRequests[0], {
    request: 1,
    symbol: 'ESH7',
    exchange: 'CME',
  });

  const history = await provider.loadHistory({
    symbol: 'ESH7',
    exchange: 'CME',
    periodSec: 60,
    fromSec: minuteStart - 600,
    toSec: minuteStart,
  });
  assert.equal(history.complete, true);
  assert.equal(history.pages, 1);
  assert.deepEqual(history.bars.map((b) => b.time), [minuteStart - 120, minuteStart - 60]);
  assert.equal(history.bars[0].open, 7000);
  assert.equal(history.bars[1].close, 7002);
  assert.equal(history.bars[1].source, 'rithmic-history');
  assert.equal(history.bars[1].status, 'official');
  assert.equal(history.bars[1].buyVolume, 60);
  assert.equal(history.bars[1].sellVolume, 40);

  const replayRequest = server.received.find((m) => m.templateId === 202);
  assert.equal(replayRequest?.message?.bar_type, 2);
  assert.equal(replayRequest?.message?.bar_type_period, 1);
  assert.equal(replayRequest?.message?.resume_bars, true);
  await waitFor(() => provider.getStatus().state === 'live', 1000, 'live status');
  assert.equal(provider.getStatus().historyAvailable, true);
  assert.equal(provider.getStatus().bookState, 'synced');

  // Snapshot seed was emitted with isSnapshot, never as a bar print in itself.
  const seed = events.find((e) => e.type === 'trade' && e.trade.isSnapshot === true);
  assert.ok(seed && seed.type === 'trade');
  assert.equal(seed.trade.price, 7002);
  assert.equal(seed.trade.cumulativeVolume, 1500);

  // Live trade.
  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 2 | 4 | 8,
    clear_bits: 0,
    trade_price: 7002.5,
    trade_size_64: 3,
    aggressor: 1,
    net_change: 6,
    percent_change: 0.09,
    volume: 1503,
    ssboe: minuteStart,
    usecs: 500_000,
  });
  await waitFor(() => events.some((e) => e.type === 'trade' && !e.trade.isSnapshot), 1000, 'live trade');
  const liveTrade = events.find((e) => e.type === 'trade' && !e.trade.isSnapshot);
  assert.ok(liveTrade && liveTrade.type === 'trade');
  assert.equal(liveTrade.trade.price, 7002.5);
  assert.equal(liveTrade.trade.size, 3);
  assert.equal(liveTrade.trade.aggressor, 'buy');
  assert.equal(liveTrade.trade.cumulativeVolume, 1503);
  assert.equal(liveTrade.trade.eventTimeMs, minuteStart * 1000 + 500);
  const tradesBefore = events.filter((e) => e.type === 'trade').length;

  // Volume-only update changes state but is not a new trade print.
  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 8,
    volume: 1600,
    ssboe: minuteStart,
    usecs: 600_000,
  });
  await sleep(60);
  assert.equal(events.filter((e) => e.type === 'trade').length, tradesBefore);

  // Next trade carries the updated cumulative volume and updates vwap.
  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 8 | 16,
    trade_price: 7002.75,
    trade_size_64: 2,
    aggressor: 2,
    volume: 1605,
    vwap: 7001.5,
    ssboe: minuteStart,
    usecs: 700_000,
  });
  await waitFor(() => events.some((e) => e.type === 'trade' && e.trade.price === 7002.75), 1000, 'second live trade');
  const secondTrade = events.find((e) => e.type === 'trade' && e.trade.price === 7002.75);
  assert.ok(secondTrade && secondTrade.type === 'trade');
  assert.equal(secondTrade.trade.aggressor, 'sell');
  assert.equal(secondTrade.trade.cumulativeVolume, 1605);
  assert.equal(secondTrade.trade.vwap, 7001.5);

  // Partial BBO update preserves the untouched bid/lean fields.
  server.pushTicker('BestBidOffer', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 2,
    ask_price: 7002.5,
    ask_size_64: 7,
    ask_orders: 3,
    ask_implicit_size_64: 1,
    ssboe: minuteStart,
    usecs: 800_000,
  });
  await waitFor(() => events.some((e) => e.type === 'quote' && e.quote.ask?.price === 7002.5), 1000, 'BBO delta');
  const quoteEvent = [...events].reverse().find((e) => e.type === 'quote' && e.quote.ask?.price === 7002.5);
  assert.ok(quoteEvent && quoteEvent.type === 'quote');
  assert.equal(quoteEvent.quote.bid?.price, 7002);
  assert.equal(quoteEvent.quote.bid?.size, 5);
  assert.equal(quoteEvent.quote.leanPrice, 7002.1);
  assert.equal(quoteEvent.quote.ask?.size, 7);
  assert.equal(quoteEvent.quote.ask?.orders, 3);
  assert.equal(quoteEvent.quote.ask?.implicitSize, 1);
  assert.equal(quoteEvent.quote.timeMs, minuteStart * 1000 + 800);

  // SOLO order book delta: update size, delete level, leave ask side untouched.
  const bookBefore = events.filter((e) => e.type === 'book').length;
  server.pushTicker('OrderBook', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1,
    update_type: 7,
    bid_price: [7002, 7001.75, 7001.5],
    bid_size_64: [8, 0, 0],
    bid_orders: [3, 0, 0],
    impl_bid_size_64: [0, 0, 0],
    ssboe: minuteStart,
    usecs: 900_000,
  });
  await waitFor(() => events.filter((e) => e.type === 'book').length > bookBefore, 1000, 'SOLO book update');
  let bookEvent = [...events].reverse().find((e) => e.type === 'book');
  assert.ok(bookEvent && bookEvent.type === 'book');
  assert.deepEqual(bookEvent.book.bids.map((l) => [l.price, l.size]), [[7002, 8]]);
  assert.deepEqual(bookEvent.book.asks.map((l) => [l.price, l.size]), [[7002.25, 4], [7002.5, 6]]);
  assert.equal(bookEvent.book.state, 'synced');

  // BEGIN/MIDDLE/END batch emits nothing until END, then applies atomically.
  const bookCountBeforeBatch = events.filter((e) => e.type === 'book').length;
  server.pushTicker('OrderBook', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1,
    update_type: 4,
    bid_price: [7002],
    bid_size_64: [9],
    bid_orders: [4],
    impl_bid_size_64: [0],
    ssboe: minuteStart,
    usecs: 910_000,
  });
  server.pushTicker('OrderBook', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 2,
    update_type: 5,
    ask_price: [7002.25, 7002.75],
    ask_size_64: [0, 5],
    ask_orders: [0, 2],
    impl_ask_size_64: [0, 0],
    ssboe: minuteStart,
    usecs: 920_000,
  });
  await sleep(80);
  assert.equal(events.filter((e) => e.type === 'book').length, bookCountBeforeBatch, 'BEGIN/MIDDLE must not emit');
  server.pushTicker('OrderBook', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 0,
    update_type: 6,
    ssboe: minuteStart,
    usecs: 930_000,
  });
  await waitFor(() => events.filter((e) => e.type === 'book').length > bookCountBeforeBatch, 1000, 'END batch commit');
  bookEvent = [...events].reverse().find((e) => e.type === 'book');
  assert.ok(bookEvent && bookEvent.type === 'book');
  assert.deepEqual(bookEvent.book.bids.map((l) => [l.price, l.size]), [[7002, 9]]);
  assert.deepEqual(bookEvent.book.asks.map((l) => [l.price, l.size]), [[7002.5, 6], [7002.75, 5]]);
  assert.equal(bookEvent.book.timeMs, minuteStart * 1000 + 930);

  // Live TimeBar is finalized with close marker converted to open time.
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
  await waitFor(() => events.some((e) => e.type === 'officialBar'), 1000, 'official live bar');
  const official = events.find((e) => e.type === 'officialBar');
  assert.ok(official && official.type === 'officialBar');
  assert.equal(official.bar.time, minuteStart);
  assert.equal(official.bar.close, 7005);
  assert.equal(official.bar.source, 'rithmic-live');
  assert.equal(official.bar.status, 'official');
  assert.equal(official.bar.buyVolume, 300);
  assert.equal(official.bar.sellVolume, 200);

  // Graceful stop unsubscribes both feeds, logs out both plants and emits stopped status.
  await provider.stop();
  assert.ok(server.received.some((m) => m.templateId === 100 && m.message?.request === 2 && m.info.infraType === 1));
  assert.ok(server.received.some((m) => m.templateId === 200 && m.message?.request === 2 && m.info.infraType === 3));
  assert.ok(server.received.some((m) => m.templateId === 12 && m.info.infraType === 1));
  assert.ok(server.received.some((m) => m.templateId === 12 && m.info.infraType === 3));
  assert.equal(provider.getStatus().state, 'stopped');

  // No credentials ever leaked into provider events or snapshots.
  const serialized = JSON.stringify({ events, snapshot: provider.getSnapshot(), status: provider.getStatus() });
  assert.equal(serialized.includes('test-pass'), false);
});

test('auth failure rejects start without reconnect loop', async (t) => {
  const server = new FakeRithmicServer({ loginRpCode: ['1', 'Invalid credentials'] });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeProvider(server, { reconnectBaseMs: 30, reconnectMaxMs: 60 });
  await assert.rejects(
    provider.start(),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, '1');
      assert.match((error as Error).message, /Invalid credentials/);
      return true;
    },
  );
  await waitFor(() => provider.getStatus().state === 'auth_failed', 500, 'auth_failed status');
  const attemptsAfterReject = server.loginAttempts;
  await sleep(180);
  assert.equal(server.loginAttempts, attemptsAfterReject, 'must not retry invalid credentials');
  await provider.stop();
});

test('ticker reconnect re-subscribes, restores book state and triggers gap backfill', async (t) => {
  const minuteStart = Math.floor(Date.now() / 60_000) * 60;
  let historyRequests = 0;
  const server = new FakeRithmicServer({
    historyFrames: (_request, id) => {
      historyRequests += 1;
      if (historyRequests === 1) {
        return [
          { ...historyFrame(minuteStart - 120, 7000, 7001, 100), user_msg: [id] },
          { ...historyFrame(minuteStart - 60, 7001, 7002, 120), user_msg: [id] },
          { rq_handler_rp_code: [], rp_code: ['0'], user_msg: [id] },
        ];
      }
      return [{ rq_handler_rp_code: [], rp_code: ['0'], user_msg: [id] }];
    },
    onSubscribe: (_info, message) => {
      if (message.symbol === 'ESH7') pushInitialSnapshots(server, minuteStart);
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });

  const provider = makeProvider(server, { historyPageLimit: 10 });
  t.after(async () => {
    await provider.stop();
  });
  const events: ProviderEvent[] = [];
  provider.on((event) => events.push(event));
  await provider.start();
  await provider.loadHistory({
    symbol: 'ESH7',
    exchange: 'CME',
    periodSec: 60,
    fromSec: minuteStart - 600,
    toSec: minuteStart,
  });
  await waitFor(() => provider.getStatus().state === 'live', 1000, 'initial live');
  assert.equal(server.tickerInfo?.subscriptions.length, 1);
  assert.equal(historyRequests, 1);

  server.dropPlant('ticker');
  await waitFor(() => events.some((e) => e.type === 'book' && e.book.state === 'unavailable'), 1000, 'book reset');
  await waitFor(
    () => server.received.filter((m) => m.templateId === 100 && m.message?.request === 1 && m.info.infraType === 1).length >= 2,
    2000,
    'resubscribe',
  );
  await waitFor(() => provider.getStatus().state === 'live', 2000, 'live after reconnect');
  await waitFor(() => historyRequests >= 2, 2000, 'gap backfill request');
  assert.equal(provider.getStatus().plants.ticker, 'ready');
  assert.equal(provider.getStatus().bookState, 'synced');
  assert.equal(server.loginAttempts >= 3, true, 'ticker, history, and reconnected ticker logins');
  await provider.stop();
});

test('history replay failure degrades status while live ticks keep streaming', async (t) => {
  const minuteStart = Math.floor(Date.now() / 60_000) * 60;
  const server = new FakeRithmicServer({
    historyFrames: (_request, id) => [
      { rq_handler_rp_code: [], rp_code: ['5', 'History denied'], user_msg: [id] },
    ],
    onSubscribe: (_info, message) => {
      if (message.symbol === 'ESH7') pushInitialSnapshots(server, minuteStart);
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeProvider(server);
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
  assert.equal(history.complete, false);
  assert.deepEqual(history.bars, []);
  await waitFor(() => provider.getStatus().state === 'degraded', 1000, 'degraded status');
  assert.equal(provider.getStatus().historyAvailable, false);
  assert.match(provider.getStatus().error?.message ?? '', /History denied/);

  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 8,
    trade_price: 7003,
    trade_size_64: 2,
    aggressor: 1,
    volume: 1607,
    ssboe: minuteStart,
    usecs: 1_000_000,
  });
  await waitFor(() => events.some((e) => e.type === 'trade' && e.trade.price === 7003), 1000, 'live tick in degraded mode');
  await provider.stop();
});

function profileMinuteFrame(marker: number, prices: number[], bidVolumes: number[], askVolumes: number[], id: string) {
  const volume = bidVolumes.reduce((a, b) => a + b, 0) + askVolumes.reduce((a, b) => a + b, 0);
  return {
    user_msg: [id],
    rq_handler_rp_code: ['0'],
    rp_code: [],
    symbol: 'ESH7',
    exchange: 'CME',
    period: '1',
    marker,
    num_trades: prices.length,
    volume,
    bid_volume: bidVolumes.reduce((a, b) => a + b, 0),
    ask_volume: askVolumes.reduce((a, b) => a + b, 0),
    open_price: prices[0],
    high_price: Math.max(...prices),
    low_price: Math.min(...prices),
    close_price: prices[prices.length - 1],
    profile_price: prices,
    profile_no_aggressor_volume_64: prices.map(() => 0),
    profile_bid_volume_64: bidVolumes,
    profile_ask_volume_64: askVolumes,
  };
}

function tickPrintFrame(closeSec: number, usec: number, price: number, size: number, id: string, seq: string) {
  return {
    user_msg: [id],
    rq_handler_rp_code: ['0'],
    rp_code: [],
    symbol: 'ESH7',
    exchange: 'CME',
    type: 1,
    sub_type: 1,
    type_specifier: '1',
    data_bar_seq_num: [seq],
    num_trades: 1,
    volume: size,
    bid_volume: 0,
    ask_volume: size,
    open_price: price,
    close_price: price,
    high_price: price,
    low_price: price,
    data_bar_ssboe: [closeSec - 1, closeSec],
    data_bar_usecs: [0, usec],
  };
}

function terminalFrame(id: string) {
  return { user_msg: [id], rq_handler_rp_code: [], rp_code: ['0'] };
}

test('loadVolumeProfile native-first combines completed minute profiles with tick remainder', async (t) => {
  const base = 1_790_000_040; // minute-aligned
  const fromSec = base;
  const toSec = base + 90; // one complete minute + 31 seconds of the next minute
  const server = new FakeRithmicServer({
    volumeProfileFrames: (request, id) => {
      assert.equal(request.start_index, fromSec);
      assert.equal(request.finish_index, base + 120); // nativeEndSec (base+60) + 60 guard
      return [
        profileMinuteFrame(base + 60, [7000, 7000.25], [6, 3], [4, 2], id),
        terminalFrame(id),
      ];
    },
    tickReplayFrames: (request, id) => {
      assert.equal(request.bar_type, 1);
      assert.equal(request.bar_type_specifier, '1');
      assert.equal(request.resume_bars, true);
      assert.equal(request.start_index, base + 60);
      assert.equal(request.finish_index, toSec);
      return [
        tickPrintFrame(base + 60, 500_000, 7000.5, 3, id, 's1'),
        tickPrintFrame(base + 90, 0, 7000.25, 2, id, 's2'),
        tickPrintFrame(base + 91, 0, 7999, 99, id, 'out-of-window'),
        terminalFrame(id),
      ];
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeProvider(server);
  t.after(async () => {
    await provider.stop();
  });
  await provider.start();
  const slice = await provider.loadVolumeProfile({
    symbol: 'ESH7',
    exchange: 'CME',
    fromSec,
    toSec,
    mode: 'native-first',
  });
  assert.equal(slice.complete, true);
  assert.equal(slice.source, 'rithmic-profile+ticks');
  assert.deepEqual(slice.levels, [
    { price: 7000, volume: 10 },
    { price: 7000.25, volume: 7 },
    { price: 7000.5, volume: 3 },
  ]);
  assert.deepEqual(
    slice.buckets?.map((bucket) => ({ timeSec: bucket.timeSec, levels: bucket.levels })),
    [
      {
        timeSec: base,
        levels: [
          { price: 7000, volume: 10 },
          { price: 7000.25, volume: 5 },
        ],
      },
      {
        timeSec: base + 60,
        levels: [
          { price: 7000.25, volume: 2 },
          { price: 7000.5, volume: 3 },
        ],
      },
    ],
  );
  const firstBucketCells = slice.buckets?.[0]?.cells;
  assert.deepEqual(
    firstBucketCells?.map((cell) => [cell.price, cell.bidVolume, cell.askVolume]),
    [
      [7000, 6, 4],
      [7000.25, 3, 2],
    ],
  );
  assert.ok(server.received.some((m) => m.templateId === 208 && m.info.infraType === 3));
  assert.ok(server.received.some((m) => m.templateId === 206 && m.info.infraType === 3));
});

test('loadVolumeProfile falls back to full 1-tick replay when native profile is denied', async (t) => {
  const base = 1_790_000_040;
  const fromSec = base;
  const toSec = base + 90;
  const server = new FakeRithmicServer({
    volumeProfileFrames: (_request, id) => [
      { user_msg: [id], rq_handler_rp_code: [], rp_code: ['13', 'permission denied'] },
    ],
    tickReplayFrames: (request, id) => {
      assert.equal(request.start_index, fromSec);
      assert.equal(request.finish_index, toSec);
      return [
        tickPrintFrame(base + 5, 0, 7001, 4, id, 's1'),
        tickPrintFrame(base + 65, 250_000, 7001.25, 2, id, 's2'),
        terminalFrame(id),
      ];
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeProvider(server);
  t.after(async () => {
    await provider.stop();
  });
  await provider.start();
  const slice = await provider.loadVolumeProfile({
    symbol: 'ESH7',
    exchange: 'CME',
    fromSec,
    toSec,
    mode: 'native-first',
  });
  assert.equal(slice.complete, true);
  assert.equal(slice.source, 'rithmic-ticks');
  assert.deepEqual(slice.levels, [
    { price: 7001, volume: 4 },
    { price: 7001.25, volume: 2 },
  ]);
  assert.deepEqual(
    slice.buckets?.map((bucket) => ({ timeSec: bucket.timeSec, levels: bucket.levels })),
    [
      { timeSec: base, levels: [{ price: 7001, volume: 4 }] },
      { timeSec: base + 60, levels: [{ price: 7001.25, volume: 2 }] },
    ],
  );
  assert.ok(server.received.some((m) => m.templateId === 206 && m.message?.start_index === fromSec));
});

test('truncated tick replay sends RequestResumeBars with request_key and continues on the original request', async (t) => {
  const base = 1_790_000_040;
  const fromSec = base;
  const toSec = base + 5;
  let originalId = '';
  let resumed = false;
  const server = new FakeRithmicServer({
    tickReplayFrames: (_request, id) => {
      originalId = id;
      return [
        tickPrintFrame(base + 1, 0, 7002, 3, id, 's1'),
        { user_msg: [id], request_key: 'rk-77', rq_handler_rp_code: [], rp_code: [] },
      ];
    },
    onResume: (key, _resumeId) => {
      if (key !== 'rk-77' || resumed) return;
      resumed = true;
      server.pushHistory('ResponseTickBarReplay', {
        ...tickPrintFrame(base + 2, 0, 7002.25, 5, originalId, 's2'),
      });
      server.pushHistory('ResponseTickBarReplay', { ...terminalFrame(originalId) });
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeProvider(server);
  t.after(async () => {
    await provider.stop();
  });
  await provider.start();
  const slice = await provider.loadVolumeProfile({
    symbol: 'ESH7',
    exchange: 'CME',
    fromSec,
    toSec,
    mode: 'ticks-only',
  });
  assert.equal(resumed, true);
  assert.equal(slice.source, 'rithmic-ticks');
  assert.deepEqual(slice.levels, [
    { price: 7002, volume: 3 },
    { price: 7002.25, volume: 5 },
  ]);
  assert.deepEqual(
    slice.buckets?.map((bucket) => ({ timeSec: bucket.timeSec, levels: bucket.levels })),
    [
      {
        timeSec: base,
        levels: [
          { price: 7002, volume: 3 },
          { price: 7002.25, volume: 5 },
        ],
      },
    ],
  );
  const resumeMsg = server.received.find((m) => m.templateId === 210);
  assert.equal(resumeMsg?.message?.request_key, 'rk-77');
});

test('loadFootprintTicks requests the full tick range without user_max_count', async (t) => {
  const base = 1_790_000_040;
  const seen: Array<Record<string, unknown>> = [];
  const server = new FakeRithmicServer({
    tickReplayFrames: (request, id) => {
      seen.push(request);
      assert.equal(request.start_index, base - 900);
      assert.equal(request.finish_index, base + 5);
      assert.equal('user_max_count' in request, false);
      return [
        tickPrintFrame(base + 1, 0, 7010, 4, id, 's1'),
        tickPrintFrame(base + 2, 0, 7010.25, 2, id, 's2'),
        terminalFrame(id),
      ];
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeProvider(server);
  t.after(async () => {
    await provider.stop();
  });
  await provider.start();
  const result = await provider.loadFootprintTicks({
    symbol: 'ESH7',
    exchange: 'CME',
    fromSec: base - 900,
    toSec: base + 5,
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(
    result.ticks.map((tick) => [tick.price, tick.size, tick.askVolume]),
    [
      [7010, 4, 4],
      [7010.25, 2, 2],
    ],
  );
});

test('loadFootprintTicks pages backwards when Rithmic silently caps a tick replay', async (t) => {
  const base = 1_790_000_040;
  const prints = [
    { sec: base + 20, price: 7020, size: 1 },
    { sec: base + 40, price: 7021, size: 2 },
    { sec: base + 60, price: 7022, size: 3 },
    { sec: base + 80, price: 7023, size: 4 },
    { sec: base + 99, price: 7024, size: 5 },
  ];
  const requests: Array<{ start?: number; finish?: number }> = [];
  const server = new FakeRithmicServer({
    tickReplayFrames: (request, id) => {
      requests.push({ start: Number(request.start_index), finish: Number(request.finish_index) });
      const start = Number(request.start_index);
      const finish = Number(request.finish_index);
      // Emulate a server that caps at 2 newest prints in the requested window.
      const matching = prints.filter((print) => print.sec >= start && print.sec <= finish).slice(-2);
      return [
        ...matching.map((print, index) =>
          tickPrintFrame(print.sec, 0, print.price, print.size, id, `p${index}-${print.sec}`),
        ),
        terminalFrame(id),
      ];
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeProvider(server, { tickReplayPageHint: 2 });
  t.after(async () => {
    await provider.stop();
  });
  await provider.start();
  const result = await provider.loadFootprintTicks({
    symbol: 'ESH7',
    exchange: 'CME',
    fromSec: base,
    toSec: base + 100,
  });
  assert.ok(result.pages > 1);
  assert.ok(requests.length > 1);
  // Every requested page moves the finish boundary earlier.
  for (let i = 1; i < requests.length; i += 1) {
    assert.ok(Number(requests[i].finish) < Number(requests[i - 1].finish));
  }
  assert.deepEqual(
    result.ticks.map((tick) => [Math.floor(tick.timeMs / 1000), tick.price, tick.size]),
    prints.map((print) => [print.sec, print.price, print.size]),
  );
  assert.equal(result.complete, true);
});

test('loadFootprintTicks pages forwards when a capped replay returns the oldest ticks', async (t) => {
  const base = 1_790_000_040;
  const prints = [20, 40, 60, 80, 99].map((offset, index) => ({
    sec: base + offset,
    price: 7030 + index,
    size: index + 1,
  }));
  const server = new FakeRithmicServer({
    tickReplayFrames: (request, id) => {
      const start = Number(request.start_index);
      const finish = Number(request.finish_index);
      const matching = prints.filter((print) => print.sec >= start && print.sec <= finish).slice(0, 2);
      return [
        ...matching.map((print, index) =>
          tickPrintFrame(print.sec, 0, print.price, print.size, id, `f${index}-${print.sec}`),
        ),
        terminalFrame(id),
      ];
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeProvider(server, { tickReplayPageHint: 2 });
  t.after(async () => {
    await provider.stop();
  });
  await provider.start();
  const result = await provider.loadFootprintTicks({
    symbol: 'ESH7',
    exchange: 'CME',
    fromSec: base,
    toSec: base + 100,
  });
  assert.ok(result.pages > 1);
  assert.deepEqual(
    result.ticks.map((tick) => [Math.floor(tick.timeMs / 1000), tick.price, tick.size]),
    prints.map((print) => [print.sec, print.price, print.size]),
  );
  assert.equal(result.complete, true);
});

test('front-month mode resolves via template 113 before reference data and subscription', async (t) => {
  const minuteStart = Math.floor(Date.now() / 60_000) * 60;
  const server = new FakeRithmicServer({
    tradingSymbol: 'ESZ6',
    historyFrames: (_request, id) => [{ rq_handler_rp_code: [], rp_code: ['0'], user_msg: [id] }],
    onSubscribe: (_info, message) => {
      if (message.symbol === 'ESZ6') {
        server.pushTicker('OrderBook', { ...bookImagePayload(minuteStart), symbol: 'ESZ6' });
      }
    },
  });
  await server.start();
  t.after(async () => {
    await server.close();
  });
  const provider = makeProvider(server, { symbolMode: 'front-month', symbol: 'ES', exchange: 'CME' });
  const instrument = await provider.start();
  assert.equal(instrument.symbol, 'ESZ6');
  const frontMonth = server.received.find((m) => m.templateId === 113);
  assert.equal(frontMonth?.message?.symbol, 'ES');
  const ref = server.received.find((m) => m.templateId === 14);
  assert.equal(ref?.message?.symbol, 'ESZ6');
  const subscribe = server.received.find((m) => m.templateId === 100);
  assert.equal(subscribe?.message?.symbol, 'ESZ6');
  await provider.stop();
});
