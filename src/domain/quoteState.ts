import type { Quote, QuoteSide } from './types.js';

export const QUOTE_PRESENCE = {
  BID: 1,
  ASK: 2,
  LEAN_PRICE: 4,
} as const;

export interface QuoteDelta {
  presenceBits: number;
  clearBits?: number;
  isSnapshot?: boolean;
  timeMs: number;
  bid?: Partial<QuoteSide>;
  ask?: Partial<QuoteSide>;
  leanPrice?: number;
}

export interface QuoteStateSnapshot {
  bid?: QuoteSide;
  ask?: QuoteSide;
  leanPrice?: number;
  timeMs?: number;
}

function mergeSide(previous: QuoteSide | undefined, incoming: Partial<QuoteSide> | undefined): QuoteSide | undefined {
  if (!incoming) return previous;
  if (incoming.price === undefined || !Number.isFinite(incoming.price)) return previous;
  if (!previous) {
    return {
      price: incoming.price,
      size: incoming.size ?? 0,
      orders: incoming.orders,
      implicitSize: incoming.implicitSize,
    };
  }
  return {
    price: incoming.price,
    size: incoming.size ?? previous.size,
    orders: incoming.orders ?? previous.orders,
    implicitSize: incoming.implicitSize ?? previous.implicitSize,
  };
}

export class QuoteState {
  private state: QuoteStateSnapshot = {};

  getState(): QuoteStateSnapshot {
    return { ...this.state };
  }

  reset(): void {
    this.state = {};
  }

  apply(delta: QuoteDelta): QuoteStateSnapshot {
    const base: QuoteStateSnapshot = delta.isSnapshot ? {} : { ...this.state };
    const clear = delta.clearBits ?? 0;

    if (clear & QUOTE_PRESENCE.BID) delete base.bid;
    if (clear & QUOTE_PRESENCE.ASK) delete base.ask;
    if (clear & QUOTE_PRESENCE.LEAN_PRICE) delete base.leanPrice;

    if (delta.presenceBits & QUOTE_PRESENCE.BID) {
      const merged = mergeSide(base.bid, delta.bid);
      if (merged) base.bid = merged;
    }
    if (delta.presenceBits & QUOTE_PRESENCE.ASK) {
      const merged = mergeSide(base.ask, delta.ask);
      if (merged) base.ask = merged;
    }
    if (delta.presenceBits & QUOTE_PRESENCE.LEAN_PRICE && delta.leanPrice !== undefined) {
      base.leanPrice = delta.leanPrice;
    }

    base.timeMs = delta.timeMs;
    this.state = base;
    return this.getState();
  }

  toQuote(symbol: string, exchange: string, isSnapshot?: boolean): Quote {
    const quote: Quote = {
      symbol,
      exchange,
      timeMs: this.state.timeMs ?? 0,
    };
    if (this.state.bid) quote.bid = this.state.bid;
    if (this.state.ask) quote.ask = this.state.ask;
    if (this.state.leanPrice !== undefined) quote.leanPrice = this.state.leanPrice;
    if (isSnapshot) quote.isSnapshot = true;
    return quote;
  }
}
