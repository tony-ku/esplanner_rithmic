import type { ProtoObject } from './proto.js';

export const TEMPLATE_VERSION = '5.55';

export const TEMPLATE_ID = {
  LOGIN: 10,
  LOGOUT: 12,
  SYSTEM_INFO: 16,
  HEARTBEAT: 18,
  SYSTEM_GATEWAY_INFO: 20,
  REFERENCE_DATA: 14,
  MD_UPDATE: 100,
  FRONT_MONTH: 113,
  DEPTH_BY_ORDER_SNAPSHOT: 115,
  DEPTH_BY_ORDER_UPDATES: 117,
  TIME_BAR_UPDATE: 200,
  TIME_BAR_REPLAY: 202,
  TICK_BAR_REPLAY: 206,
  VOLUME_PROFILE_MINUTE_BARS: 208,
  RESUME_BARS: 210,
} as const;

export const INFRA_TYPE = {
  TICKER_PLANT: 1,
  ORDER_PLANT: 2,
  HISTORY_PLANT: 3,
  PNL_PLANT: 4,
  REPOSITORY_PLANT: 5,
} as const;

export const UPDATE_BITS = {
  LAST_TRADE: 1,
  BBO: 2,
  ORDER_BOOK: 4,
} as const;

export const ALL_MARKET_DATA_BITS =
  UPDATE_BITS.LAST_TRADE | UPDATE_BITS.BBO | UPDATE_BITS.ORDER_BOOK;

export const REQUEST_ACTION = {
  SUBSCRIBE: 1,
  UNSUBSCRIBE: 2,
} as const;

export const BAR_TYPE = {
  SECOND_BAR: 1,
  MINUTE_BAR: 2,
  DAILY_BAR: 3,
  WEEKLY_BAR: 4,
} as const;

export function barTypeForPeriod(periodSec: number): { barType: number; count: number } {
  if (!Number.isInteger(periodSec) || periodSec <= 0) throw new Error(`Invalid bar period: ${periodSec}`);
  if (periodSec < 60 && 60 % periodSec === 0) return { barType: BAR_TYPE.SECOND_BAR, count: periodSec };
  if (periodSec >= 60 && periodSec % 60 === 0) return { barType: BAR_TYPE.MINUTE_BAR, count: periodSec / 60 };
  throw new Error(`Unsupported bar period ${periodSec}s: use a divisor of 60 or a multiple of 60`);
}

export function buildLoginPayload(input: {
  user: string;
  password: string;
  systemName: string;
  infraType: number;
  appName: string;
  appVersion: string;
  aggregatedQuotes?: boolean;
}): ProtoObject {
  const payload: ProtoObject = {
    template_id: TEMPLATE_ID.LOGIN,
    template_version: TEMPLATE_VERSION,
    user: input.user,
    password: input.password,
    app_name: input.appName,
    app_version: input.appVersion,
    system_name: input.systemName,
    infra_type: input.infraType,
  };
  if (input.aggregatedQuotes !== undefined) payload.aggregated_quotes = input.aggregatedQuotes;
  return payload;
}

export function buildLogoutPayload(): ProtoObject {
  return { template_id: TEMPLATE_ID.LOGOUT };
}

export function buildHeartbeatPayload(): ProtoObject {
  return { template_id: TEMPLATE_ID.HEARTBEAT };
}

export function buildSystemInfoPayload(): ProtoObject {
  return { template_id: TEMPLATE_ID.SYSTEM_INFO };
}

export function buildSystemGatewayInfoPayload(systemName: string): ProtoObject {
  return { template_id: TEMPLATE_ID.SYSTEM_GATEWAY_INFO, system_name: systemName };
}

export function buildReferenceDataPayload(symbol: string, exchange: string): ProtoObject {
  return { template_id: TEMPLATE_ID.REFERENCE_DATA, symbol, exchange };
}

export function buildFrontMonthPayload(symbol: string, exchange: string, needUpdates = false): ProtoObject {
  return { template_id: TEMPLATE_ID.FRONT_MONTH, symbol, exchange, need_updates: needUpdates };
}

export function buildMarketDataUpdatePayload(input: {
  symbol: string;
  exchange: string;
  request: number;
  updateBits: number;
}): ProtoObject {
  return {
    template_id: TEMPLATE_ID.MD_UPDATE,
    symbol: input.symbol,
    exchange: input.exchange,
    request: input.request,
    update_bits: input.updateBits,
  };
}

export function buildDepthByOrderSnapshotPayload(input: {
  symbol: string;
  exchange: string;
  depthPrice?: number;
}): ProtoObject {
  const payload: ProtoObject = {
    template_id: TEMPLATE_ID.DEPTH_BY_ORDER_SNAPSHOT,
    symbol: input.symbol,
    exchange: input.exchange,
  };
  if (input.depthPrice !== undefined) payload.depth_price = input.depthPrice;
  return payload;
}

export function buildDepthByOrderUpdatesPayload(input: {
  symbol: string;
  exchange: string;
  request: number;
  depthPrice?: number;
}): ProtoObject {
  const payload: ProtoObject = {
    template_id: TEMPLATE_ID.DEPTH_BY_ORDER_UPDATES,
    symbol: input.symbol,
    exchange: input.exchange,
    request: input.request,
  };
  if (input.depthPrice !== undefined) payload.depth_price = input.depthPrice;
  return payload;
}

export function buildTimeBarReplayPayload(input: {
  symbol: string;
  exchange: string;
  periodSec: number;
  startIndex: number;
  finishIndex: number;
  userMaxCount?: number;
  resumeBars?: boolean;
}): ProtoObject {
  const { barType, count } = barTypeForPeriod(input.periodSec);
  return {
    template_id: TEMPLATE_ID.TIME_BAR_REPLAY,
    symbol: input.symbol,
    exchange: input.exchange,
    bar_type: barType,
    bar_type_period: count,
    start_index: input.startIndex,
    finish_index: input.finishIndex,
    user_max_count: input.userMaxCount ?? 10000,
    direction: 1, // FIRST
    time_order: 1, // FORWARDS
    resume_bars: input.resumeBars ?? true,
  };
}

export function buildTimeBarUpdatePayload(input: {
  symbol: string;
  exchange: string;
  periodSec: number;
  request: number;
}): ProtoObject {
  const { barType, count } = barTypeForPeriod(input.periodSec);
  return {
    template_id: TEMPLATE_ID.TIME_BAR_UPDATE,
    symbol: input.symbol,
    exchange: input.exchange,
    request: input.request,
    bar_type: barType,
    bar_type_period: count,
  };
}

export function buildVolumeProfileRequestPayload(input: {
  symbol: string;
  exchange: string;
  fromSec: number;
  toSec: number;
  userMaxCount?: number;
  resumeBars?: boolean;
}): ProtoObject {
  return {
    template_id: TEMPLATE_ID.VOLUME_PROFILE_MINUTE_BARS,
    symbol: input.symbol,
    exchange: input.exchange,
    bar_type_period: 1,
    start_index: input.fromSec,
    finish_index: input.toSec,
    user_max_count: input.userMaxCount ?? 10000,
    resume_bars: input.resumeBars ?? true,
  };
}

export function buildTickBarReplayPayload(input: {
  symbol: string;
  exchange: string;
  fromSec: number;
  toSec: number;
  userMaxCount?: number;
  resumeBars?: boolean;
}): ProtoObject {
  const payload: ProtoObject = {
    template_id: TEMPLATE_ID.TICK_BAR_REPLAY,
    symbol: input.symbol,
    exchange: input.exchange,
    bar_type: 1, // TICK_BAR
    bar_sub_type: 1, // REGULAR
    bar_type_specifier: '1', // 1 trade per bar
    start_index: input.fromSec,
    finish_index: input.toSec,
    direction: 1, // FIRST
    time_order: 1, // FORWARDS
    resume_bars: input.resumeBars ?? true,
  };
  if (input.userMaxCount !== undefined) payload.user_max_count = input.userMaxCount;
  return payload;
}

export function buildResumeBarsPayload(requestKey: string): ProtoObject {
  return {
    template_id: TEMPLATE_ID.RESUME_BARS,
    request_key: requestKey,
  };
}
