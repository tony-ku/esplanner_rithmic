import type { Aggressor } from './types.js';

export const TRADE_PRESENCE = {
  LAST_TRADE: 1,
  NET_CHANGE: 2,
  PERCENT_CHANGE: 4,
  VOLUME: 8,
  VWAP: 16,
} as const;

export interface TradeDelta {
  presenceBits: number;
  clearBits?: number;
  isSnapshot?: boolean;
  price?: number;
  size?: number;
  aggressor?: Aggressor;
  netChange?: number;
  percentChange?: number;
  cumulativeVolume?: number;
  vwap?: number;
  gatewayTimeMs: number;
  sourceTimeMs?: number;
  exchangeOrderId?: string;
  aggressorExchangeOrderId?: string;
}

export interface TradeStateSnapshot {
  price?: number;
  size?: number;
  aggressor?: Aggressor;
  netChange?: number;
  percentChange?: number;
  cumulativeVolume?: number;
  vwap?: number;
  gatewayTimeMs?: number;
  sourceTimeMs?: number;
  exchangeOrderId?: string;
  aggressorExchangeOrderId?: string;
}

export interface TradeStateApplyResult {
  state: TradeStateSnapshot;
  isNewTrade: boolean;
}

export function chooseEventTimeMs(gatewayTimeMs: number, sourceTimeMs?: number): number {
  const gatewayOk = Number.isFinite(gatewayTimeMs) && gatewayTimeMs > 0;
  const sourceOk = sourceTimeMs !== undefined && Number.isFinite(sourceTimeMs) && sourceTimeMs > 0;
  if (sourceOk && gatewayOk) {
    return Math.abs(sourceTimeMs - gatewayTimeMs) <= 5000 ? sourceTimeMs : gatewayTimeMs;
  }
  if (sourceOk) return sourceTimeMs;
  return gatewayOk ? gatewayTimeMs : 0;
}

export class TradeState {
  private state: TradeStateSnapshot = {};

  getState(): TradeStateSnapshot {
    return { ...this.state };
  }

  reset(): void {
    this.state = {};
  }

  apply(delta: TradeDelta): TradeStateApplyResult {
    const base: TradeStateSnapshot = delta.isSnapshot ? {} : { ...this.state };
    const clear = delta.clearBits ?? 0;

    if (clear & TRADE_PRESENCE.LAST_TRADE) {
      delete base.price;
      delete base.size;
      delete base.aggressor;
      delete base.exchangeOrderId;
      delete base.aggressorExchangeOrderId;
    }
    if (clear & TRADE_PRESENCE.NET_CHANGE) delete base.netChange;
    if (clear & TRADE_PRESENCE.PERCENT_CHANGE) delete base.percentChange;
    if (clear & TRADE_PRESENCE.VOLUME) delete base.cumulativeVolume;
    if (clear & TRADE_PRESENCE.VWAP) delete base.vwap;

    base.gatewayTimeMs = delta.gatewayTimeMs;
    base.sourceTimeMs = delta.sourceTimeMs;

    if (delta.presenceBits & TRADE_PRESENCE.NET_CHANGE && delta.netChange !== undefined) {
      base.netChange = delta.netChange;
    }
    if (delta.presenceBits & TRADE_PRESENCE.PERCENT_CHANGE && delta.percentChange !== undefined) {
      base.percentChange = delta.percentChange;
    }
    if (delta.presenceBits & TRADE_PRESENCE.VOLUME && delta.cumulativeVolume !== undefined) {
      base.cumulativeVolume = delta.cumulativeVolume;
    }
    if (delta.presenceBits & TRADE_PRESENCE.VWAP && delta.vwap !== undefined) {
      base.vwap = delta.vwap;
    }

    let isNewTrade = false;
    if (delta.presenceBits & TRADE_PRESENCE.LAST_TRADE && delta.price !== undefined && Number.isFinite(delta.price)) {
      base.price = delta.price;
      base.size = delta.size;
      base.aggressor = delta.aggressor ?? 'unknown';
      base.exchangeOrderId = delta.exchangeOrderId;
      base.aggressorExchangeOrderId = delta.aggressorExchangeOrderId;
      isNewTrade = !delta.isSnapshot;
    }

    this.state = base;
    return { state: { ...this.state }, isNewTrade };
  }
}
