import test from 'node:test';
import assert from 'node:assert/strict';
import { QuoteState, QUOTE_PRESENCE } from '../../src/domain/quoteState.js';
import {
  TRADE_PRESENCE,
  TradeState,
  chooseEventTimeMs,
} from '../../src/domain/tradeState.js';

const ALL_TRADE_BITS =
  TRADE_PRESENCE.LAST_TRADE |
  TRADE_PRESENCE.NET_CHANGE |
  TRADE_PRESENCE.PERCENT_CHANGE |
  TRADE_PRESENCE.VOLUME |
  TRADE_PRESENCE.VWAP;

test('LastTrade snapshot seeds state but is not a new trade', () => {
  const state = new TradeState();
  const result = state.apply({
    presenceBits: ALL_TRADE_BITS,
    isSnapshot: true,
    price: 7070.25,
    size: 3,
    aggressor: 'buy',
    netChange: 6.5,
    percentChange: 0.09,
    cumulativeVolume: 12345,
    vwap: 7069.5,
    gatewayTimeMs: 1_000_000,
    sourceTimeMs: 999_000,
  });
  assert.equal(result.isNewTrade, false);
  assert.equal(result.state.price, 7070.25);
  assert.equal(result.state.cumulativeVolume, 12345);
  assert.equal(result.state.vwap, 7069.5);
});

test('LastTrade deltas apply only presence bits and honour clear bits', () => {
  const state = new TradeState();
  state.apply({
    presenceBits: ALL_TRADE_BITS,
    isSnapshot: true,
    price: 7070,
    size: 1,
    aggressor: 'buy',
    netChange: 6,
    percentChange: 0.08,
    cumulativeVolume: 100,
    vwap: 7069,
    gatewayTimeMs: 1000,
  });

  const volumeOnly = state.apply({
    presenceBits: TRADE_PRESENCE.VOLUME,
    cumulativeVolume: 110,
    gatewayTimeMs: 2000,
  });
  assert.equal(volumeOnly.isNewTrade, false);
  assert.equal(volumeOnly.state.cumulativeVolume, 110);
  assert.equal(volumeOnly.state.price, 7070);

  const trade = state.apply({
    presenceBits: TRADE_PRESENCE.LAST_TRADE | TRADE_PRESENCE.NET_CHANGE,
    clearBits: TRADE_PRESENCE.VWAP,
    price: 7071.25,
    size: 4,
    aggressor: 'sell',
    netChange: 7.25,
    gatewayTimeMs: 3000,
    sourceTimeMs: 2990,
  });
  assert.equal(trade.isNewTrade, true);
  assert.equal(trade.state.price, 7071.25);
  assert.equal(trade.state.size, 4);
  assert.equal(trade.state.aggressor, 'sell');
  assert.equal(trade.state.netChange, 7.25);
  assert.equal(trade.state.percentChange, 0.08);
  assert.equal(trade.state.vwap, undefined);
  assert.equal(trade.state.cumulativeVolume, 110);
  assert.equal(trade.state.sourceTimeMs, 2990);

  const cleared = state.apply({
    presenceBits: 0,
    clearBits: TRADE_PRESENCE.LAST_TRADE | TRADE_PRESENCE.NET_CHANGE,
    gatewayTimeMs: 4000,
  });
  assert.equal(cleared.isNewTrade, false);
  assert.equal(cleared.state.price, undefined);
  assert.equal(cleared.state.size, undefined);
  assert.equal(cleared.state.netChange, undefined);
  assert.equal(cleared.state.cumulativeVolume, 110);
});

test('chooseEventTimeMs prefers source clock within 5s of gateway clock', () => {
  assert.equal(chooseEventTimeMs(10_000, 9_000), 9_000);
  assert.equal(chooseEventTimeMs(10_000, 4_000), 10_000);
  assert.equal(chooseEventTimeMs(10_000, 15_001), 10_000);
  assert.equal(chooseEventTimeMs(10_000, undefined), 10_000);
  assert.equal(chooseEventTimeMs(0, 9_000), 9_000);
  assert.equal(chooseEventTimeMs(0, undefined), 0);
});

test('QuoteState merges partial BBO updates from independent sides', () => {
  const state = new QuoteState();
  state.apply({
    presenceBits: QUOTE_PRESENCE.BID | QUOTE_PRESENCE.ASK | QUOTE_PRESENCE.LEAN_PRICE,
    isSnapshot: true,
    timeMs: 1000,
    bid: { price: 7070, size: 12, orders: 3 },
    ask: { price: 7070.25, size: 8, orders: 2 },
    leanPrice: 7070.1,
  });

  state.apply({
    presenceBits: QUOTE_PRESENCE.BID,
    timeMs: 2000,
    bid: { price: 7070, size: 20 },
  });
  let snapshot = state.getState();
  assert.equal(snapshot.bid?.size, 20);
  assert.equal(snapshot.bid?.orders, 3, 'missing fields keep prior value');
  assert.equal(snapshot.ask?.price, 7070.25);
  assert.equal(snapshot.leanPrice, 7070.1);

  state.apply({
    presenceBits: 0,
    clearBits: QUOTE_PRESENCE.ASK | QUOTE_PRESENCE.LEAN_PRICE,
    timeMs: 3000,
  });
  snapshot = state.getState();
  assert.equal(snapshot.ask, undefined);
  assert.equal(snapshot.leanPrice, undefined);
  assert.equal(snapshot.bid?.price, 7070);
  const quote = state.toQuote('ESH7', 'CME');
  assert.equal(quote.bid?.price, 7070);
  assert.equal(quote.ask, undefined);
  assert.equal(quote.timeMs, 3000);

  state.apply({
    presenceBits: QUOTE_PRESENCE.ASK,
    isSnapshot: true,
    timeMs: 4000,
    ask: { price: 7071, size: 5 },
  });
  snapshot = state.getState();
  assert.equal(snapshot.bid, undefined, 'snapshot resets previous state');
  assert.equal(snapshot.ask?.price, 7071);
});
