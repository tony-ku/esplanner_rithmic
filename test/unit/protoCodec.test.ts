import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBaseTemplateId, decodeMessage, encodeMessage, optionalSafeInt } from '../../src/providers/rprotocol/proto.js';
import { decodeFrame, encodeFrame } from '../../src/providers/rprotocol/framing.js';
import {
  ALL_MARKET_DATA_BITS,
  INFRA_TYPE,
  REQUEST_ACTION,
  TEMPLATE_ID,
  TEMPLATE_VERSION,
  barTypeForPeriod,
  buildFrontMonthPayload,
  buildHeartbeatPayload,
  buildLoginPayload,
  buildLogoutPayload,
  buildMarketDataUpdatePayload,
  buildReferenceDataPayload,
  buildResumeBarsPayload,
  buildTickBarReplayPayload,
  buildTimeBarReplayPayload,
  buildTimeBarUpdatePayload,
  buildVolumeProfileRequestPayload,
} from '../../src/providers/rprotocol/messages.js';
import {
  decodeBestBidOffer,
  decodeFrontMonthContract,
  decodeLastTrade,
  decodeOrderBook,
  decodeReferenceData,
  decodeTickBarReplay,
  decodeTimeBar,
  decodeVolumeAtPrice,
  decodeVolumeProfileMinuteBar,
  instrumentFromReference,
  rithmicTimeToMs,
} from '../../src/providers/rprotocol/decoder.js';
import {
  isReplayDataFrame,
  isReplayTerminalFrame,
  isReplayTruncationNotice,
} from '../../src/providers/rprotocol/history.js';

const TS = 1_790_000_000;

test('request builders use the official template IDs and field names', () => {
  assert.equal(TEMPLATE_VERSION, '5.55');
  const login = buildLoginPayload({
    user: 'u',
    password: 'p',
    systemName: 'Rithmic Test',
    infraType: INFRA_TYPE.TICKER_PLANT,
    appName: 'app',
    appVersion: '1.0',
    aggregatedQuotes: false,
  });
  assert.equal(login.template_id, 10);
  assert.equal(login.template_version, '5.55');
  assert.equal(login.aggregated_quotes, false);
  const loginFrame = encodeFrame('RequestLogin', { ...login, user_msg: ['login-1'] });
  const decodedLogin = decodeFrame(loginFrame);
  assert.equal(decodedLogin.templateId, 10);
  assert.equal(decodedLogin.typeName, 'RequestLogin');
  assert.equal(decodedLogin.message?.user_msg[0], 'login-1');
  assert.equal(decodedLogin.message?.user, 'u');

  const md = buildMarketDataUpdatePayload({
    symbol: 'ESH7',
    exchange: 'CME',
    request: REQUEST_ACTION.SUBSCRIBE,
    updateBits: ALL_MARKET_DATA_BITS,
  });
  assert.equal(ALL_MARKET_DATA_BITS, 7);
  const decodedMd = decodeFrame(encodeFrame('RequestMarketDataUpdate', { ...md, user_msg: ['md-1'] }));
  assert.equal(decodedMd.templateId, 100);
  assert.equal(decodedMd.message?.update_bits, 7);
  assert.equal(decodedMd.message?.request, 1);

  assert.equal(TEMPLATE_ID.TIME_BAR_UPDATE, 200);
  const timeBarSub = buildTimeBarUpdatePayload({
    symbol: 'ESH7',
    exchange: 'CME',
    periodSec: 60,
    request: REQUEST_ACTION.SUBSCRIBE,
  });
  assert.equal(timeBarSub.template_id, 200);
  assert.equal(timeBarSub.bar_type, 2);
  assert.equal(timeBarSub.bar_type_period, 1);
  const decodedSub = decodeFrame(encodeFrame('RequestTimeBarUpdate', { ...timeBarSub, user_msg: ['tb-1'] }));
  assert.equal(decodedSub.templateId, 200);
  assert.equal(decodedSub.message?.bar_type, 2);

  const replay = buildTimeBarReplayPayload({
    symbol: 'ESH7',
    exchange: 'CME',
    periodSec: 60,
    startIndex: 1000,
    finishIndex: 2000,
  });
  assert.equal(replay.template_id, 202);
  assert.equal(replay.direction, 1);
  assert.equal(replay.time_order, 1);
  assert.equal(replay.resume_bars, true);
  assert.equal(replay.user_max_count, 10000);
  const decodedReplay = decodeFrame(encodeFrame('RequestTimeBarReplay', { ...replay, user_msg: ['hist-1'] }));
  assert.equal(decodedReplay.templateId, 202);
  assert.equal(decodedReplay.message?.finish_index, 2000);

  assert.equal(buildHeartbeatPayload().template_id, 18);
  assert.equal(buildLogoutPayload().template_id, 12);
  assert.equal(buildReferenceDataPayload('ESH7', 'CME').template_id, 14);
  assert.equal(buildFrontMonthPayload('ES', 'CME').template_id, 113);
});

test('barTypeForPeriod maps second and minute periods', () => {
  assert.deepEqual(barTypeForPeriod(5), { barType: 1, count: 5 });
  assert.deepEqual(barTypeForPeriod(60), { barType: 2, count: 1 });
  assert.deepEqual(barTypeForPeriod(300), { barType: 2, count: 5 });
  assert.throws(() => barTypeForPeriod(7));
  assert.throws(() => barTypeForPeriod(0));
});

test('framing: one frame = one protobuf, Base template decode, unknown template safe', () => {
  const response = encodeFrame('ResponseLogin', {
    template_id: 11,
    template_version: '5.55',
    user_msg: ['login-1'],
    rp_code: ['0'],
    heartbeat_interval: 30,
    unique_user_id: 'abc',
  });
  assert.equal(decodeBaseTemplateId(response), 11);
  const frame = decodeFrame(response);
  assert.equal(frame.templateId, 11);
  assert.equal(frame.typeName, 'ResponseLogin');
  assert.equal(frame.message?.heartbeat_interval, 30);
  assert.equal(frame.message?.user_msg[0], 'login-1');

  const unknown = encodeMessage('Base', { template_id: 999 });
  const unknownFrame = decodeFrame(unknown);
  assert.equal(unknownFrame.templateId, 999);
  assert.equal(unknownFrame.typeName, undefined);
  assert.throws(() => decodeBaseTemplateId(Buffer.from([])));
});

test('64-bit safe integer helpers reject values beyond Number.MAX_SAFE_INTEGER', () => {
  assert.equal(optionalSafeInt('5000000000', 'size'), 5_000_000_000);
  assert.equal(optionalSafeInt(12, 'size'), 12);
  assert.equal(optionalSafeInt(undefined, 'size'), undefined);
  assert.throws(() => optionalSafeInt('9007199254740992', 'size'), /safe integer/);
  assert.throws(() => optionalSafeInt(-1n - 9007199254740992n, 'size'), /safe integer/);
  assert.throws(() => optionalSafeInt('abc', 'size'));
});

test('rithmicTimeToMs combines seconds, microseconds and nanosecond remainder', () => {
  assert.equal(rithmicTimeToMs(1, 500_000, 123), 1500);
  assert.equal(rithmicTimeToMs(TS, 123_456), TS * 1000 + 123);
  assert.equal(rithmicTimeToMs(TS, 123_456, 789), TS * 1000 + 123);
  assert.equal(rithmicTimeToMs(0, 1), undefined);
  assert.equal(rithmicTimeToMs(undefined, undefined), undefined);
});

test('LastTrade decoder reads presence bits, 64-bit size/volume, aggressor and timestamps', () => {
  const rawFrame = encodeFrame('LastTrade', {
    template_id: 150,
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 2 | 4 | 8 | 16,
    clear_bits: 0,
    is_snapshot: false,
    trade_price: 7070.25,
    trade_size_64: 5_000_000_000,
    aggressor: 1,
    exchange_order_id: 'eo-1',
    aggressor_exchange_order_id: 'aeo-2',
    net_change: 6.5,
    percent_change: 0.09,
    volume: 5_000_000_000,
    vwap: 7069.5,
    ssboe: TS,
    usecs: 123_456,
    source_ssboe: TS,
    source_usecs: 123_456,
    source_nsecs: 789,
  });
  const frame = decodeFrame(rawFrame);
  assert.equal(frame.templateId, 150);
  assert.equal(frame.typeName, 'LastTrade');
  assert.equal(frame.message?.trade_size, undefined);
  assert.equal(String(frame.message?.trade_size_64), '5000000000');

  const decoded = decodeLastTrade(frame.message as Record<string, any>);
  assert.equal(decoded.symbol, 'ESH7');
  assert.equal(decoded.delta.isSnapshot, false);
  assert.equal(decoded.delta.price, 7070.25);
  assert.equal(decoded.delta.size, 5_000_000_000);
  assert.equal(decoded.delta.aggressor, 'buy');
  assert.equal(decoded.delta.netChange, 6.5);
  assert.equal(decoded.delta.percentChange, 0.09);
  assert.equal(decoded.delta.cumulativeVolume, 5_000_000_000);
  assert.equal(decoded.delta.vwap, 7069.5);
  assert.equal(decoded.delta.exchangeOrderId, 'eo-1');
  assert.equal(decoded.gatewayTimeMs, TS * 1000 + 123);
  assert.equal(decoded.sourceTimeMs, TS * 1000 + 123);

  const snapshot = decodeLastTrade({
    template_id: 150,
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 8,
    is_snapshot: true,
    trade_price: 7069.75,
    trade_size: 7,
    aggressor: 2,
    volume: 800,
    ssboe: TS,
    usecs: 0,
    user_msg: [],
  });
  assert.equal(snapshot.delta.isSnapshot, true);
  assert.equal(snapshot.delta.size, 7, 'legacy trade_size fallback when _64 absent');
  assert.equal(snapshot.delta.aggressor, 'sell');
  assert.equal(snapshot.delta.netChange, undefined);
  assert.equal(snapshot.delta.cumulativeVolume, 800);
});

test('BestBidOffer decoder reads both sides, 64-bit sizes and lean price', () => {
  const rawFrame = encodeFrame('BestBidOffer', {
    template_id: 151,
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 7,
    clear_bits: 0,
    is_snapshot: false,
    bid_price: 7070,
    bid_size_64: 5_000_000_001,
    bid_orders: 3,
    bid_implicit_size_64: 2,
    bid_time: '12:00:00',
    ask_price: 7070.25,
    ask_size_64: 8,
    ask_orders: 2,
    ask_implicit_size_64: 0,
    ask_time: '12:00:01',
    lean_price: 7070.1,
    ssboe: TS,
    usecs: 500_000,
  });
  const frame = decodeFrame(rawFrame);
  assert.equal(frame.typeName, 'BestBidOffer');
  const decoded = decodeBestBidOffer(frame.message as Record<string, any>);
  assert.equal(decoded.delta.presenceBits, 7);
  assert.deepEqual(decoded.delta.bid, {
    price: 7070,
    size: 5_000_000_001,
    orders: 3,
    implicitSize: 2,
  });
  assert.deepEqual(decoded.delta.ask, {
    price: 7070.25,
    size: 8,
    orders: 2,
    implicitSize: 0,
  });
  assert.equal(decoded.delta.leanPrice, 7070.1);
  assert.equal(decoded.delta.timeMs, TS * 1000 + 500);
});

test('OrderBook decoder zips 64-bit parallel arrays and rejects misaligned arrays', () => {
  const rawFrame = encodeFrame('OrderBook', {
    template_id: 156,
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 3,
    update_type: 3,
    bid_price: [7069.75, 7070],
    bid_size_64: [20, 10],
    bid_orders: [2, 1],
    impl_bid_size_64: [0, 0],
    ask_price: [7070.25, 7070.5],
    ask_size_64: [8, 15],
    ask_orders: [1, 4],
    impl_ask_size_64: [0, 0],
    ssboe: TS,
    usecs: 0,
  });
  const frame = decodeFrame(rawFrame);
  assert.equal(frame.typeName, 'OrderBook');
  const decoded = decodeOrderBook(frame.message as Record<string, any>);
  assert.equal(decoded.message.updateType, 3);
  assert.equal(decoded.message.presenceBits, 3);
  assert.deepEqual(decoded.message.bids, [
    { price: 7069.75, size: 20, orders: 2, implicitSize: 0 },
    { price: 7070, size: 10, orders: 1, implicitSize: 0 },
  ]);
  assert.deepEqual(decoded.message.asks, [
    { price: 7070.25, size: 8, orders: 1, implicitSize: 0 },
    { price: 7070.5, size: 15, orders: 4, implicitSize: 0 },
  ]);

  const badFrame = encodeFrame('OrderBook', {
    template_id: 156,
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1,
    update_type: 7,
    bid_price: [7070, 7069.75],
    bid_size_64: [10],
    impl_bid_size_64: [0],
    ssboe: TS,
    usecs: 0,
  });
  assert.throws(() => decodeOrderBook(decodeFrame(badFrame).message as Record<string, any>), /does not match/);
});

test('TimeBar decoder converts marker close time to open time and classifies end frames', () => {
  const raw = {
    template_id: 203,
    user_msg: ['hist-1'],
    rq_handler_rp_code: ['0'],
    rp_code: [],
    symbol: 'ESH7',
    exchange: 'CME',
    type: 2,
    period: '1',
    marker: 1_700_000_100,
    num_trades: 5,
    volume: 100,
    bid_volume: 40,
    ask_volume: 60,
    open_price: 7000,
    high_price: 7002,
    low_price: 6999,
    close_price: 7001,
  };
  const frame = decodeFrame(encodeFrame('ResponseTimeBarReplay', raw));
  assert.equal(frame.typeName, 'ResponseTimeBarReplay');
  assert.equal(isReplayDataFrame(frame.message as Record<string, any>), true);
  assert.equal(isReplayTerminalFrame(frame.message as Record<string, any>), false);
  const bar = decodeTimeBar(frame.message as Record<string, any>, 60, 'rithmic-history');
  assert.deepEqual(bar, {
    time: 1_700_000_040,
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
  });

  const terminalFrame = decodeFrame(
    encodeFrame('ResponseTimeBarReplay', {
      template_id: 203,
      user_msg: ['hist-1'],
      rq_handler_rp_code: [],
      rp_code: ['0'],
    }),
  );
  const terminal = terminalFrame.message as Record<string, any>;
  assert.equal(isReplayTerminalFrame(terminal), true);
  assert.equal(isReplayDataFrame(terminal), false);
  assert.equal(decodeTimeBar(terminal, 60, 'rithmic-history'), null);

  const liveBar = decodeFrame(
    encodeFrame('TimeBar', {
      template_id: 250,
      symbol: 'ESH7',
      exchange: 'CME',
      type: 2,
      period: '1',
      marker: 1_700_000_160,
      num_trades: 2,
      volume: 9,
      bid_volume: 4,
      ask_volume: 5,
      open_price: 7001,
      high_price: 7003,
      low_price: 7000,
      close_price: 7002,
    }),
  );
  const live = decodeTimeBar(liveBar.message as Record<string, any>, 60, 'rithmic-live');
  assert.equal(live?.time, 1_700_000_100);
  assert.equal(live?.source, 'rithmic-live');
});

test('reference data and front-month decoding produce a normalized instrument', () => {
  const referenceFrame = decodeFrame(
    encodeFrame('ResponseReferenceData', {
      template_id: 15,
      user_msg: ['ref-1'],
      rp_code: ['0'],
      presence_bits: 0xffff,
      symbol: 'ESH7',
      exchange: 'CME',
      trading_symbol: 'ESH7',
      trading_exchange: 'CME',
      symbol_name: 'E-mini S&P 500',
      currency: 'USD',
      expiration_date: '20270319',
      tick_size_type: 'standard',
      price_display_format: 'decimal',
      min_qprice_change: 0.25,
      min_qprice_change_precision: 2,
      single_point_value: 50,
    }),
  );
  const ref = decodeReferenceData(referenceFrame.message as Record<string, any>, 'ESH7', 'CME');
  const instrument = instrumentFromReference(ref, 'rprotocol');
  assert.equal(instrument.symbol, 'ESH7');
  assert.equal(instrument.exchange, 'CME');
  assert.equal(instrument.tickSize, 0.25);
  assert.equal(instrument.pricePrecision, 2);
  assert.equal(instrument.tickValue, 12.5);
  assert.equal(instrument.description, 'E-mini S&P 500');
  assert.equal(instrument.expirationDate, '20270319');
  assert.throws(
    () => decodeReferenceData({ symbol: 'ESH7', exchange: 'CME', min_qprice_change: 0 }, 'ESH7', 'CME'),
    /tick size/,
  );

  const fmFrame = decodeFrame(
    encodeFrame('ResponseFrontMonthContract', {
      template_id: 114,
      user_msg: ['fm-1'],
      rp_code: ['0'],
      symbol: 'ES',
      exchange: 'CME',
      is_front_month_symbol: true,
      trading_symbol: 'ESZ6',
      trading_exchange: 'CME',
    }),
  );
  assert.deepEqual(decodeFrontMonthContract(fmFrame.message as Record<string, any>, 'ES', 'CME'), {
    symbol: 'ESZ6',
    exchange: 'CME',
  });
  assert.equal(decodeFrontMonthContract({ template_id: 114, symbol: 'ES', exchange: 'CME' }, 'ES', 'CME'), null);
});

test('volume profile / tick replay / resume request builders and decoders', () => {
  const profileReq = buildVolumeProfileRequestPayload({ symbol: 'ESH7', exchange: 'CME', fromSec: 1000, toSec: 2000 });
  assert.equal(profileReq.template_id, 208);
  assert.equal(profileReq.bar_type_period, 1);
  assert.equal(profileReq.resume_bars, true);
  const decodedProfileReq = decodeFrame(encodeFrame('RequestVolumeProfileMinuteBars', { ...profileReq, user_msg: ['vp-1'] }));
  assert.equal(decodedProfileReq.typeName, 'RequestVolumeProfileMinuteBars');

  const tickReq = buildTickBarReplayPayload({ symbol: 'ESH7', exchange: 'CME', fromSec: 1000, toSec: 2000 });
  assert.equal(tickReq.template_id, 206);
  assert.equal(tickReq.bar_type, 1);
  assert.equal(tickReq.bar_sub_type, 1);
  assert.equal(tickReq.bar_type_specifier, '1');
  assert.equal(tickReq.resume_bars, true);
  assert.equal('user_max_count' in tickReq, false);
  const decodedTickReq = decodeFrame(encodeFrame('RequestTickBarReplay', { ...tickReq, user_msg: ['tk-1'] }));
  assert.equal(decodedTickReq.typeName, 'RequestTickBarReplay');

  const resumeReq = buildResumeBarsPayload('rk-9');
  assert.equal(resumeReq.template_id, 210);
  assert.equal(resumeReq.request_key, 'rk-9');
  assert.equal(decodeFrame(encodeFrame('RequestResumeBars', { ...resumeReq, user_msg: ['rs-1'] })).typeName, 'RequestResumeBars');

  const tickFrame = decodeFrame(
    encodeFrame('ResponseTickBarReplay', {
      template_id: 207,
      user_msg: ['tk-1'],
      rq_handler_rp_code: ['0'],
      rp_code: [],
      symbol: 'ESH7',
      exchange: 'CME',
      type: 1,
      sub_type: 1,
      type_specifier: '1',
      data_bar_seq_num: ['seq-1'],
      num_trades: 1,
      volume: 4,
      bid_volume: 0,
      ask_volume: 4,
      open_price: 7112.5,
      close_price: 7112.5,
      high_price: 7112.5,
      low_price: 7112.5,
      data_bar_ssboe: [1_790_000_000, 1_790_000_001],
      data_bar_usecs: [0, 411_000],
    }),
  );
  assert.equal(tickFrame.typeName, 'ResponseTickBarReplay');
  const print = decodeTickBarReplay(tickFrame.message as Record<string, any>);
  assert.deepEqual(print, {
    price: 7112.5,
    size: 4,
    timeMs: 1_790_000_001_411,
    seq: 'seq-1',
    bidVolume: 0,
    askVolume: 4,
  });
  assert.equal(decodeTickBarReplay({ template_id: 207, rq_handler_rp_code: ['0'], rp_code: [] }), null);
  assert.equal(isReplayTruncationNotice(tickFrame.message as Record<string, any>), false);

  const profileFrame = decodeFrame(
    encodeFrame('ResponseVolumeProfileMinuteBars', {
      template_id: 209,
      user_msg: ['vp-1'],
      rq_handler_rp_code: ['0'],
      rp_code: [],
      symbol: 'ESH7',
      exchange: 'CME',
      period: '1',
      marker: 1_700_000_100,
      num_trades: 5,
      volume: 100,
      bid_volume: 35,
      ask_volume: 65,
      open_price: 7000,
      high_price: 7001,
      low_price: 7000,
      close_price: 7000.5,
      profile_price: [7000, 7000.25, 7001],
      profile_no_aggressor_volume_64: [0, 0, 0],
      profile_bid_volume_64: [10, 20, 5],
      profile_ask_volume_64: [5, 40, 20],
    }),
  );
  assert.equal(profileFrame.typeName, 'ResponseVolumeProfileMinuteBars');
  const minute = decodeVolumeProfileMinuteBar(profileFrame.message as Record<string, any>, 60);
  assert.equal(minute?.time, 1_700_000_040);
  assert.equal(minute?.reportedVolume, 100);
  assert.equal(minute?.profileVolume, 100);
  assert.deepEqual(minute?.levels, [
    { price: 7000, volume: 15 },
    { price: 7000.25, volume: 60 },
    { price: 7001, volume: 25 },
  ]);
  assert.deepEqual(
    minute?.cells.map((cell) => ({
      price: cell.price,
      bidVolume: cell.bidVolume,
      askVolume: cell.askVolume,
      neutralVolume: cell.neutralVolume,
    })),
    [
      { price: 7000, bidVolume: 10, askVolume: 5, neutralVolume: 0 },
      { price: 7000.25, bidVolume: 20, askVolume: 40, neutralVolume: 0 },
      { price: 7001, bidVolume: 5, askVolume: 20, neutralVolume: 0 },
    ],
  );
  assert.equal(minute?.open, 7000);
  assert.equal(minute?.high, 7001);
  assert.equal(minute?.low, 7000);
  assert.equal(minute?.close, 7000.5);
  assert.equal(minute?.trades, 5);
  assert.equal(decodeVolumeProfileMinuteBar({ template_id: 209, rq_handler_rp_code: [], rp_code: ['0'] }), null);
  assert.throws(
    () =>
      decodeVolumeProfileMinuteBar(
        {
          marker: 1_700_000_100,
          profile_price: [7000, 7000.25],
          profile_bid_volume_64: [10],
        },
        60,
      ),
    /does not match/,
  );

  // Truncation notice: request_key only, no data, no response code.
  const notice = { template_id: 209, request_key: 'rk-9', rq_handler_rp_code: [], rp_code: [], user_msg: ['vp-1'] };
  assert.equal(isReplayTruncationNotice(notice), true);
  assert.equal(isReplayTerminalFrame(notice), false);
  assert.equal(isReplayTruncationNotice({ ...notice, rp_code: ['0'] }), false);
  assert.equal(isReplayTruncationNotice({ template_id: 209, request_key: 'rk-9', marker: 100 }), false);

  const vap = decodeVolumeAtPrice(
    {
      trade_price: [7000, 7000.25],
      volume_at_price_64: ['10', '20'],
      ssboe: 1_700_000_000,
      usecs: 0,
    },
    );
  assert.deepEqual(vap.levels, [
    { price: 7000, volume: 10 },
    { price: 7000.25, volume: 20 },
  ]);
});

test('decoded messages keep template IDs aligned with the official table', () => {
  const heartbeat = decodeMessage('ResponseHeartbeat', encodeFrame('ResponseHeartbeat', {
    template_id: 19,
    user_msg: ['hb-1'],
    rp_code: ['0'],
  }));
  assert.equal(heartbeat.template_id, 19);
  const base = decodeMessage('Base', encodeMessage('Base', { template_id: 77 }), );
  assert.equal(base.template_id, 77);
});
