import { decimalsForTickSize } from '../../domain/price.js';
import { BOOK_PRESENCE, type BookInputLevel, type BookMessage } from '../../domain/bookEngine.js';
import { QUOTE_PRESENCE, type QuoteDelta } from '../../domain/quoteState.js';
import { TRADE_PRESENCE, type TradeDelta } from '../../domain/tradeState.js';
import type {
  Aggressor,
  Bar,
  FootprintPriceCell,
  Instrument,
  QuoteSide,
  ValueAreaLevel,
} from '../../domain/types.js';
import type { ProviderKind } from '../../domain/types.js';
import { optionalFiniteNumber, optionalSafeInt, type ProtoObject } from './proto.js';

export function decodeAggressor(value: unknown): Aggressor {
  if (value === 1) return 'buy';
  if (value === 2) return 'sell';
  return 'unknown';
}

/**
 * Rithmic timestamps are ssboe (seconds) + usecs (microseconds) and, for
 * exchange source clocks, an additional nanosecond remainder (`source_nsecs`)
 * added on top of the microsecond component.
 */
export function rithmicTimeToMs(secValue: unknown, usecsValue: unknown, nsecsValue?: unknown): number | undefined {
  const sec = optionalFiniteNumber(secValue, 'ssboe');
  if (sec === undefined || sec <= 0) return undefined;
  const usecs = optionalFiniteNumber(usecsValue, 'usecs') ?? 0;
  const nsecs = optionalFiniteNumber(nsecsValue, 'nsecs') ?? 0;
  if (sec > 0 && usecs < 0) throw new Error(`Negative usecs: ${usecs}`);
  if (nsecs < 0) throw new Error(`Negative nsecs: ${nsecs}`);
  const wholeSec = Math.trunc(sec);
  const wholeUsecs = Math.trunc(usecs);
  const wholeNsecs = Math.trunc(nsecs);
  const totalNanos =
    BigInt(wholeSec) * 1_000_000_000n + BigInt(wholeUsecs) * 1_000n + BigInt(wholeNsecs);
  const millis = Number(totalNanos / 1_000_000n);
  if (!Number.isSafeInteger(millis)) throw new Error(`Timestamp out of range: ${String(secValue)}`);
  return millis;
}

export interface DecodedTradeMessage {
  symbol: string;
  exchange: string;
  delta: TradeDelta;
  gatewayTimeMs: number;
  sourceTimeMs?: number;
  tradeTime?: string;
}

export function decodeLastTrade(raw: ProtoObject): DecodedTradeMessage {
  const presenceBits = optionalFiniteNumber(raw.presence_bits, 'presence_bits') ?? 0;
  const clearBits = optionalFiniteNumber(raw.clear_bits, 'clear_bits') ?? 0;
  const gatewayTimeMs = rithmicTimeToMs(raw.ssboe, raw.usecs) ?? 0;
  const sourceTimeMs = rithmicTimeToMs(raw.source_ssboe, raw.source_usecs, raw.source_nsecs);

  const delta: TradeDelta = {
    presenceBits,
    clearBits,
    isSnapshot: Boolean(raw.is_snapshot),
    gatewayTimeMs,
    sourceTimeMs,
  };

  if (presenceBits & TRADE_PRESENCE.LAST_TRADE) {
    const price = optionalFiniteNumber(raw.trade_price, 'trade_price');
    if (price !== undefined) delta.price = price;

    const size64 = optionalSafeInt(raw.trade_size_64, 'trade_size_64');
    const size32 = optionalSafeInt(raw.trade_size, 'trade_size');
    const size = size64 ?? size32;
    if (size !== undefined) delta.size = size;

    delta.aggressor = decodeAggressor(raw.aggressor);
    if (typeof raw.exchange_order_id === 'string') delta.exchangeOrderId = raw.exchange_order_id;
    if (typeof raw.aggressor_exchange_order_id === 'string') {
      delta.aggressorExchangeOrderId = raw.aggressor_exchange_order_id;
    }
  }

  if (presenceBits & TRADE_PRESENCE.NET_CHANGE) {
    const value = optionalFiniteNumber(raw.net_change, 'net_change');
    if (value !== undefined) delta.netChange = value;
  }
  if (presenceBits & TRADE_PRESENCE.PERCENT_CHANGE) {
    const value = optionalFiniteNumber(raw.percent_change, 'percent_change');
    if (value !== undefined) delta.percentChange = value;
  }
  if (presenceBits & TRADE_PRESENCE.VOLUME) {
    const value = optionalSafeInt(raw.volume, 'volume');
    if (value !== undefined) delta.cumulativeVolume = value;
  }
  if (presenceBits & TRADE_PRESENCE.VWAP) {
    const value = optionalFiniteNumber(raw.vwap, 'vwap');
    if (value !== undefined) delta.vwap = value;
  }

  return {
    symbol: typeof raw.symbol === 'string' ? raw.symbol : '',
    exchange: typeof raw.exchange === 'string' ? raw.exchange : '',
    delta,
    gatewayTimeMs,
    sourceTimeMs,
    tradeTime: typeof raw.trade_time === 'string' ? raw.trade_time : undefined,
  };
}

export function decodeBestBidOffer(raw: ProtoObject): {
  symbol: string;
  exchange: string;
  delta: QuoteDelta;
} {
  const presenceBits = optionalFiniteNumber(raw.presence_bits, 'presence_bits') ?? 0;
  const clearBits = optionalFiniteNumber(raw.clear_bits, 'clear_bits') ?? 0;
  const timeMs = rithmicTimeToMs(raw.ssboe, raw.usecs) ?? 0;
  const delta: QuoteDelta = {
    presenceBits,
    clearBits,
    isSnapshot: Boolean(raw.is_snapshot),
    timeMs,
  };

  const decodeSide = (
    prefix: 'bid' | 'ask',
  ): Partial<QuoteSide> | undefined => {
    const price = optionalFiniteNumber(raw[`${prefix}_price`], `${prefix}_price`);
    const size64 = optionalSafeInt(raw[`${prefix}_size_64`], `${prefix}_size_64`);
    const size32 = optionalSafeInt(raw[`${prefix}_size`], `${prefix}_size`);
    const size = size64 ?? size32;
    const orders = optionalSafeInt(raw[`${prefix}_orders`], `${prefix}_orders`);
    const implicit64 = optionalSafeInt(raw[`${prefix}_implicit_size_64`], `${prefix}_implicit_size_64`);
    const implicit32 = optionalSafeInt(raw[`${prefix}_implicit_size`], `${prefix}_implicit_size`);
    const implicitSize = implicit64 ?? implicit32;

    if (price === undefined) return undefined;
    const side: Partial<QuoteSide> = { price };
    if (size !== undefined) side.size = size;
    if (orders !== undefined) side.orders = orders;
    if (implicitSize !== undefined) side.implicitSize = implicitSize;
    return side;
  };

  if (presenceBits & QUOTE_PRESENCE.BID) {
    const bid = decodeSide('bid');
    if (bid) delta.bid = bid;
  }
  if (presenceBits & QUOTE_PRESENCE.ASK) {
    const ask = decodeSide('ask');
    if (ask) delta.ask = ask;
  }
  if (presenceBits & QUOTE_PRESENCE.LEAN_PRICE) {
    const lean = optionalFiniteNumber(raw.lean_price, 'lean_price');
    if (lean !== undefined) delta.leanPrice = lean;
  }

  return {
    symbol: typeof raw.symbol === 'string' ? raw.symbol : '',
    exchange: typeof raw.exchange === 'string' ? raw.exchange : '',
    delta,
  };
}

function repeatedArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function pick64(primary: unknown, fallback: unknown): unknown[] {
  const primaryArray = repeatedArray(primary);
  if (primaryArray.length > 0) return primaryArray;
  return repeatedArray(fallback);
}

function zipBookSide(
  side: 'bid' | 'ask',
  pricesRaw: unknown,
  sizes64Raw: unknown,
  sizes32Raw: unknown,
  ordersRaw: unknown,
  implicit64Raw: unknown,
  implicit32Raw: unknown,
): BookInputLevel[] {
  const prices = repeatedArray(pricesRaw);
  if (prices.length === 0) return [];
  const sizes = pick64(sizes64Raw, sizes32Raw);
  if (sizes.length !== prices.length) {
    throw new Error(
      `OrderBook ${side} size array length ${sizes.length} does not match price array length ${prices.length}`,
    );
  }
  const orders = repeatedArray(ordersRaw);
  if (orders.length > 0 && orders.length !== prices.length) {
    throw new Error(
      `OrderBook ${side} orders array length ${orders.length} does not match price array length ${prices.length}`,
    );
  }
  const implicit = pick64(implicit64Raw, implicit32Raw);
  if (implicit.length > 0 && implicit.length !== prices.length) {
    throw new Error(
      `OrderBook ${side} implicit size array length ${implicit.length} does not match price array length ${prices.length}`,
    );
  }

  return prices.map((priceRaw, index) => {
    const price = optionalFiniteNumber(priceRaw, `${side}_price[${index}]`);
    const size = optionalSafeInt(sizes[index], `${side}_size[${index}]`);
    const levelOrders = orders.length > 0 ? optionalSafeInt(orders[index], `${side}_orders[${index}]`) ?? 0 : 0;
    const implicitSize =
      implicit.length > 0 ? optionalSafeInt(implicit[index], `${side}_impl_size[${index}]`) ?? 0 : 0;
    if (price === undefined) throw new Error(`Missing OrderBook ${side} price at index ${index}`);
    if (size === undefined) throw new Error(`Missing OrderBook ${side} size at index ${index}`);
    return {
      price,
      size,
      orders: levelOrders,
      implicitSize,
    };
  });
}

export function decodeOrderBook(raw: ProtoObject): {
  symbol: string;
  exchange: string;
  message: BookMessage;
} {
  const updateType = optionalFiniteNumber(raw.update_type, 'update_type');
  if (updateType === undefined) throw new Error('OrderBook message has no update_type');
  const presenceBits = optionalFiniteNumber(raw.presence_bits, 'presence_bits') ?? 0;
  const timeMs = rithmicTimeToMs(raw.ssboe, raw.usecs) ?? 0;

  const bids = zipBookSide(
    'bid',
    raw.bid_price,
    raw.bid_size_64,
    raw.bid_size,
    raw.bid_orders,
    raw.impl_bid_size_64,
    raw.impl_bid_size,
  );
  const asks = zipBookSide(
    'ask',
    raw.ask_price,
    raw.ask_size_64,
    raw.ask_size,
    raw.ask_orders,
    raw.impl_ask_size_64,
    raw.impl_ask_size,
  );

  return {
    symbol: typeof raw.symbol === 'string' ? raw.symbol : '',
    exchange: typeof raw.exchange === 'string' ? raw.exchange : '',
    message: {
      updateType,
      presenceBits: presenceBits || (bids.length || asks.length ? BOOK_PRESENCE.BID | BOOK_PRESENCE.ASK : 0),
      bids,
      asks,
      timeMs,
    },
  };
}

export function decodeTimeBar(raw: ProtoObject, periodSec: number, source: 'rithmic-history' | 'rithmic-live'): Bar | null {
  const marker = optionalFiniteNumber(raw.marker, 'marker');
  if (marker === undefined || marker <= 0) return null;
  const open = optionalFiniteNumber(raw.open_price, 'open_price');
  const high = optionalFiniteNumber(raw.high_price, 'high_price');
  const low = optionalFiniteNumber(raw.low_price, 'low_price');
  const close = optionalFiniteNumber(raw.close_price, 'close_price');
  if (open === undefined || high === undefined || low === undefined || close === undefined) return null;
  if (open <= 0 || high <= 0 || low <= 0 || close <= 0) return null;

  const time = Math.trunc(marker) - periodSec;
  if (time <= 0) return null;
  const volume = optionalSafeInt(raw.volume, 'volume') ?? 0;
  const trades = optionalSafeInt(raw.num_trades, 'num_trades') ?? 0;
  const buyVolume = optionalSafeInt(raw.ask_volume, 'ask_volume') ?? 0;
  const sellVolume = optionalSafeInt(raw.bid_volume, 'bid_volume') ?? 0;

  return {
    time,
    open,
    high,
    low,
    close,
    volume,
    trades,
    buyVolume,
    sellVolume,
    status: 'official',
    source,
  };
}

export interface ReferenceData {
  symbol: string;
  exchange: string;
  tradingSymbol?: string;
  tradingExchange?: string;
  description?: string;
  currency?: string;
  expirationDate?: string;
  tickSize: number;
  tickSizeType?: string;
  priceDisplayFormat?: string;
  singlePointValue?: number;
  minQpriceChangePrecision?: number;
}

export function decodeReferenceData(
  raw: ProtoObject,
  fallbackSymbol: string,
  fallbackExchange: string,
): ReferenceData {
  const tickSize = optionalFiniteNumber(raw.min_qprice_change, 'min_qprice_change');
  if (tickSize === undefined || tickSize <= 0) {
    throw new Error('Reference data does not contain a valid min_qprice_change tick size');
  }
  return {
    symbol: typeof raw.symbol === 'string' && raw.symbol ? raw.symbol : fallbackSymbol,
    exchange: typeof raw.exchange === 'string' && raw.exchange ? raw.exchange : fallbackExchange,
    tradingSymbol: typeof raw.trading_symbol === 'string' && raw.trading_symbol ? raw.trading_symbol : undefined,
    tradingExchange: typeof raw.trading_exchange === 'string' && raw.trading_exchange ? raw.trading_exchange : undefined,
    description: typeof raw.symbol_name === 'string' && raw.symbol_name ? raw.symbol_name : undefined,
    currency: typeof raw.currency === 'string' && raw.currency ? raw.currency : undefined,
    expirationDate: typeof raw.expiration_date === 'string' && raw.expiration_date ? raw.expiration_date : undefined,
    tickSize,
    tickSizeType: typeof raw.tick_size_type === 'string' && raw.tick_size_type ? raw.tick_size_type : undefined,
    priceDisplayFormat:
      typeof raw.price_display_format === 'string' && raw.price_display_format ? raw.price_display_format : undefined,
    singlePointValue: optionalFiniteNumber(raw.single_point_value, 'single_point_value'),
    minQpriceChangePrecision: optionalSafeInt(raw.min_qprice_change_precision, 'min_qprice_change_precision'),
  };
}

export function instrumentFromReference(
  ref: ReferenceData,
  source: ProviderKind,
  fallbackPrecision?: number,
): Instrument {
  const tickSize = ref.tickSize;
  const pricePrecision = decimalsForTickSize(tickSize);
  const instrument: Instrument = {
    symbol: ref.tradingSymbol ?? ref.symbol,
    exchange: ref.tradingExchange ?? ref.exchange,
    displaySymbol: ref.tradingSymbol ?? ref.symbol,
    tickSize,
    pricePrecision: Math.max(pricePrecision, fallbackPrecision ?? 0),
    source,
  };
  if (ref.description) instrument.description = ref.description;
  if (ref.currency) instrument.currency = ref.currency;
  if (ref.expirationDate) instrument.expirationDate = ref.expirationDate;
  if (ref.tickSizeType) instrument.tickSizeType = ref.tickSizeType;
  if (ref.priceDisplayFormat) instrument.priceDisplayFormat = ref.priceDisplayFormat;
  if (ref.singlePointValue !== undefined) {
    instrument.tickValue = Number((ref.singlePointValue * tickSize).toPrecision(12));
  }
  return instrument;
}

export interface DecodedVolumeProfileMinuteBar {
  time: number;
  levels: ValueAreaLevel[];
  cells: FootprintPriceCell[];
  profileVolume: number;
  reportedVolume: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  trades: number;
}

function zipProfileVolumes(
  side: string,
  prices: unknown[],
  primary: unknown,
  legacy: unknown,
): number[] {
  const volumes = pick64(primary, legacy);
  if (volumes.length === 0) return new Array(prices.length).fill(0) as number[];
  if (volumes.length !== prices.length) {
    throw new Error(
      `Volume profile ${side} array length ${volumes.length} does not match price array length ${prices.length}`,
    );
  }
  return volumes.map((value, index) => optionalSafeInt(value, `${side}[${index}]`) ?? 0);
}

export function decodeVolumeProfileMinuteBar(
  raw: ProtoObject,
  periodSec = 60,
): DecodedVolumeProfileMinuteBar | null {
  const marker = optionalFiniteNumber(raw.marker, 'marker');
  if (marker === undefined || marker <= 0) return null;
  const time = Math.trunc(marker) - periodSec;
  if (time <= 0) return null;

  const prices = repeatedArray(raw.profile_price);
  const noAggressor = zipProfileVolumes(
    'profile_no_aggressor_volume_64',
    prices,
    raw.profile_no_aggressor_volume_64,
    raw.profile_no_aggressor_volume,
  );
  const bid = zipProfileVolumes(
    'profile_bid_volume_64',
    prices,
    raw.profile_bid_volume_64,
    raw.profile_bid_volume,
  );
  const ask = zipProfileVolumes(
    'profile_ask_volume_64',
    prices,
    raw.profile_ask_volume_64,
    raw.profile_ask_volume,
  );
  const noAggressorTrades = zipProfileVolumes(
    'profile_no_aggressor_trades_64',
    prices,
    raw.profile_no_aggressor_trades_64,
    raw.profile_no_aggressor_trades,
  );
  const bidTrades = zipProfileVolumes(
    'profile_bid_aggressor_trades_64',
    prices,
    raw.profile_bid_aggressor_trades_64,
    raw.profile_bid_aggressor_trades,
  );
  const askTrades = zipProfileVolumes(
    'profile_ask_aggressor_trades_64',
    prices,
    raw.profile_ask_aggressor_trades_64,
    raw.profile_ask_aggressor_trades,
  );
  const reportedVolume = optionalSafeInt(raw.volume, 'volume') ?? 0;

  const levels: ValueAreaLevel[] = [];
  const cells: FootprintPriceCell[] = [];
  let profileVolume = 0;
  for (let index = 0; index < prices.length; index += 1) {
    const price = optionalFiniteNumber(prices[index], `profile_price[${index}]`);
    if (price === undefined || price <= 0) continue;
    const volume = noAggressor[index] + bid[index] + ask[index];
    if (volume <= 0) continue;
    levels.push({ price, volume });
    cells.push({
      price,
      bidVolume: bid[index],
      askVolume: ask[index],
      neutralVolume: noAggressor[index],
      bidTrades: bidTrades[index],
      askTrades: askTrades[index],
      neutralTrades: noAggressorTrades[index],
      trades: bidTrades[index] + askTrades[index] + noAggressorTrades[index],
    });
    profileVolume += volume;
  }
  const open = optionalFiniteNumber(raw.open_price, 'open_price');
  const high = optionalFiniteNumber(raw.high_price, 'high_price');
  const low = optionalFiniteNumber(raw.low_price, 'low_price');
  const close = optionalFiniteNumber(raw.close_price, 'close_price');
  const trades = optionalSafeInt(raw.num_trades, 'num_trades') ?? 0;
  return {
    time,
    levels,
    cells,
    profileVolume,
    reportedVolume,
    ...(open !== undefined && open > 0 ? { open } : {}),
    ...(high !== undefined && high > 0 ? { high } : {}),
    ...(low !== undefined && low > 0 ? { low } : {}),
    ...(close !== undefined && close > 0 ? { close } : {}),
    trades,
  };
}

export interface DecodedTickPrint {
  price: number;
  size: number;
  timeMs: number;
  seq?: string;
  bidVolume: number;
  askVolume: number;
}

/**
 * Decode one ResponseTickBarReplay (207) data frame from a 1-trade bar replay.
 * The close timestamp is index 1 of data_bar_ssboe/usecs (index 0 is the bar
 * open, which Rithmic stamps with the request start second for the first print).
 */
export function decodeTickBarReplay(raw: ProtoObject): DecodedTickPrint | null {
  const ssboe = repeatedArray(raw.data_bar_ssboe);
  if (ssboe.length === 0) return null;
  const usecs = repeatedArray(raw.data_bar_usecs);

  const price = optionalFiniteNumber(raw.close_price ?? raw.open_price, 'close_price');
  if (price === undefined || price <= 0) return null;
  const size = optionalSafeInt(raw.volume, 'volume') ?? 0;
  if (size <= 0) return null;

  const index = ssboe.length - 1;
  const seconds = optionalFiniteNumber(ssboe[index], `data_bar_ssboe[${index}]`);
  if (seconds === undefined || seconds <= 0) return null;
  const usecValue = usecs.length > 0 ? usecs[Math.min(index, usecs.length - 1)] : 0;
  const micros = optionalFiniteNumber(usecValue, 'data_bar_usecs') ?? 0;
  const timeMs = Math.trunc(seconds) * 1000 + Math.floor(Math.max(0, micros) / 1000);

  const seqArray = repeatedArray(raw.data_bar_seq_num);
  const seq = seqArray.length > 0 ? String(seqArray[seqArray.length - 1]) : undefined;
  const bidVolume = optionalSafeInt(raw.bid_volume, 'bid_volume') ?? 0;
  const askVolume = optionalSafeInt(raw.ask_volume, 'ask_volume') ?? 0;
  return { price, size, timeMs, seq, bidVolume, askVolume };
}

export function decodeVolumeAtPrice(raw: ProtoObject): {
  levels: ValueAreaLevel[];
  timeMs?: number;
} {
  const prices = repeatedArray(raw.trade_price);
  const volumes = pick64(raw.volume_at_price_64, raw.volume_at_price);
  if (volumes.length > 0 && volumes.length !== prices.length) {
    throw new Error(
      `Volume at price array length ${volumes.length} does not match price array length ${prices.length}`,
    );
  }
  const levels: ValueAreaLevel[] = [];
  for (let index = 0; index < prices.length; index += 1) {
    const price = optionalFiniteNumber(prices[index], `trade_price[${index}]`);
    if (price === undefined || price <= 0) continue;
    const volume = volumes.length > 0 ? optionalSafeInt(volumes[index], `volume_at_price[${index}]`) ?? 0 : 0;
    if (volume > 0) levels.push({ price, volume });
  }
  const timeMs = rithmicTimeToMs(raw.ssboe, raw.usecs);
  return timeMs !== undefined ? { levels, timeMs } : { levels };
}

export function decodeFrontMonthContract(
  raw: ProtoObject,
  fallbackRoot: string,
  fallbackExchange: string,
): { symbol: string; exchange: string } | null {
  const symbol =
    (typeof raw.trading_symbol === 'string' && raw.trading_symbol) ||
    (typeof raw.symbol === 'string' && raw.symbol) ||
    '';
  const exchange =
    (typeof raw.trading_exchange === 'string' && raw.trading_exchange) ||
    (typeof raw.exchange === 'string' && raw.exchange) ||
    fallbackExchange;
  if (!symbol) return null;
  if (raw.is_front_month_symbol === false && !raw.trading_symbol) return null;
  if (fallbackRoot && symbol === fallbackRoot && !raw.trading_symbol) return null;
  return { symbol, exchange };
}
