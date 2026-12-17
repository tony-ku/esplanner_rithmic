import { decimalsForTickSize, priceToTicks, ticksToPrice, tickGridDistance } from './price.js';
import type { BookLevel, BookSnapshot, BookState } from './types.js';

export const BOOK_PRESENCE = {
  BID: 1,
  ASK: 2,
} as const;

export const BOOK_UPDATE = {
  CLEAR_ORDER_BOOK: 1,
  NO_BOOK: 2,
  SNAPSHOT_IMAGE: 3,
  BEGIN: 4,
  MIDDLE: 5,
  END: 6,
  SOLO: 7,
} as const;

export interface BookInputLevel {
  price: number;
  size: number;
  orders?: number;
  implicitSize?: number;
}

export interface BookMessage {
  updateType: number;
  presenceBits: number;
  bids?: BookInputLevel[];
  asks?: BookInputLevel[];
  timeMs: number;
}

export interface BookApplyResult {
  changed: boolean;
  snapshot: BookSnapshot;
  anomalies: string[];
}

const TICK_GRID_TOLERANCE = 0.01;

function safeCount(value: number | undefined, field: string): number {
  const resolved = value ?? 0;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new Error(`Invalid ${field}: ${String(value)}`);
  }
  return resolved;
}

export class BookEngine {
  private readonly tickSize: number;
  private readonly precision: number;
  private bids = new Map<number, BookLevel>();
  private asks = new Map<number, BookLevel>();
  private state: BookState = 'unavailable';
  private pendingBatch: BookMessage[] | null = null;
  private lastTimeMs = 0;
  private lastUpdateType: number | undefined;

  constructor(
    private readonly symbol: string,
    private readonly exchange: string,
    tickSize: number,
  ) {
    if (!Number.isFinite(tickSize) || tickSize <= 0) throw new Error('BookEngine requires a positive tick size');
    this.tickSize = tickSize;
    this.precision = decimalsForTickSize(tickSize);
  }

  getState(): BookState {
    return this.state;
  }

  getSnapshot(): BookSnapshot {
    const snapshot: BookSnapshot = {
      symbol: this.symbol,
      exchange: this.exchange,
      bids: this.sortedLevels(this.bids, true),
      asks: this.sortedLevels(this.asks, false),
      timeMs: this.lastTimeMs,
      state: this.state,
    };
    if (this.lastUpdateType !== undefined) snapshot.updateType = this.lastUpdateType;
    return snapshot;
  }

  reset(timeMs = 0): BookSnapshot {
    this.bids = new Map();
    this.asks = new Map();
    this.pendingBatch = null;
    this.lastTimeMs = timeMs;
    this.state = 'unavailable';
    this.lastUpdateType = undefined;
    return this.getSnapshot();
  }

  apply(message: BookMessage): BookApplyResult {
    const anomalies: string[] = [];
    let changed = false;
    const previousState = this.state;
    const previousTime = this.lastTimeMs;
    const previousUpdate = this.lastUpdateType;

    const finalize = (): BookApplyResult => {
      return {
        changed,
        snapshot: this.getSnapshot(),
        anomalies,
      };
    };

    const markStale = (reason: string): BookApplyResult => {
      anomalies.push(reason);
      this.pendingBatch = null;
      this.state = 'stale';
      this.lastTimeMs = message.timeMs || this.lastTimeMs;
      changed = true;
      return finalize();
    };

    const type = message.updateType;
    this.lastTimeMs = message.timeMs || this.lastTimeMs;

    if (type === BOOK_UPDATE.CLEAR_ORDER_BOOK) {
      this.pendingBatch = null;
      const hadData = this.bids.size > 0 || this.asks.size > 0;
      this.bids = new Map();
      this.asks = new Map();
      this.state = 'stale';
      this.lastUpdateType = type;
      changed = hadData || previousState !== 'stale';
      return finalize();
    }

    if (type === BOOK_UPDATE.NO_BOOK) {
      this.pendingBatch = null;
      const hadData = this.bids.size > 0 || this.asks.size > 0;
      this.bids = new Map();
      this.asks = new Map();
      this.state = 'unavailable';
      this.lastUpdateType = type;
      changed = hadData || previousState !== 'unavailable';
      return finalize();
    }

    if (type === BOOK_UPDATE.SNAPSHOT_IMAGE) {
      if (this.pendingBatch) anomalies.push('SNAPSHOT_IMAGE received during an open batch; batch discarded');
      this.pendingBatch = null;
      let bidLevels: BookLevel[] = [];
      let askLevels: BookLevel[] = [];
      try {
        bidLevels = this.normalizeLevels(message.bids, 'bid');
        askLevels = this.normalizeLevels(message.asks, 'ask');
      } catch (error) {
        anomalies.push(error instanceof Error ? error.message : String(error));
        this.state = 'stale';
        this.lastUpdateType = type;
        changed = previousState !== 'stale' || previousTime !== this.lastTimeMs || previousUpdate !== type;
        return finalize();
      }

      this.bids = new Map(bidLevels.map((level) => [priceToTicks(level.price, this.tickSize), level]));
      this.asks = new Map(askLevels.map((level) => [priceToTicks(level.price, this.tickSize), level]));
      this.state = 'synced';
      this.lastUpdateType = type;

      if (this.isCrossed()) {
        anomalies.push('Order book is crossed after snapshot image');
        this.state = 'stale';
      }
      changed = true;
      return finalize();
    }

    if (type === BOOK_UPDATE.BEGIN) {
      if (this.pendingBatch) {
        return markStale('BEGIN received while another batch is open; batch discarded');
      }
      if (this.state !== 'synced') {
        return markStale('BEGIN received before a synced book image exists');
      }
      this.pendingBatch = [message];
      // BEGIN only stages data; do not publish a new timestamp or snapshot yet.
      this.lastTimeMs = previousTime;
      this.lastUpdateType = previousUpdate;
      changed = false;
      return finalize();
    }

    if (type === BOOK_UPDATE.MIDDLE) {
      if (!this.pendingBatch) {
        return markStale('MIDDLE received without an open batch');
      }
      this.pendingBatch.push(message);
      this.lastTimeMs = previousTime;
      this.lastUpdateType = previousUpdate;
      changed = false;
      return finalize();
    }

    if (type === BOOK_UPDATE.END) {
      if (!this.pendingBatch) {
        return markStale('END received without an open batch');
      }
      this.pendingBatch.push(message);
      const batch = this.pendingBatch;
      this.pendingBatch = null;
      if (this.state !== 'synced') {
        return markStale('Batch ended while the book was not synced');
      }

      const nextBids = new Map(this.bids);
      const nextAsks = new Map(this.asks);
      let mutated = false;
      try {
        for (const item of batch) {
          if (
            item.updateType === BOOK_UPDATE.CLEAR_ORDER_BOOK ||
            item.updateType === BOOK_UPDATE.NO_BOOK ||
            item.updateType === BOOK_UPDATE.SNAPSHOT_IMAGE
          ) {
            throw new Error(`Unexpected book update type ${item.updateType} inside a batch`);
          }
          if (this.applyDelta(nextBids, nextAsks, item)) mutated = true;
        }
      } catch (error) {
        anomalies.push(error instanceof Error ? error.message : String(error));
        return markStale('Invalid book batch discarded');
      }

      this.bids = nextBids;
      this.asks = nextAsks;
      this.lastUpdateType = type;
      this.lastTimeMs = message.timeMs || this.lastTimeMs;
      if (this.isCrossed()) {
        anomalies.push('Order book is crossed after batch');
        this.state = 'stale';
        changed = true;
        return finalize();
      }
      this.state = 'synced';
      changed = mutated || previousState !== 'synced' || previousTime !== this.lastTimeMs || previousUpdate !== type;
      return finalize();
    }

    if (type === BOOK_UPDATE.SOLO) {
      if (this.state !== 'synced') {
        anomalies.push('SOLO received before a synced book image exists');
        this.lastTimeMs = message.timeMs || this.lastTimeMs;
        changed = previousTime !== this.lastTimeMs;
        return finalize();
      }
      const nextBids = new Map(this.bids);
      const nextAsks = new Map(this.asks);
      let mutated = false;
      try {
        mutated = this.applyDelta(nextBids, nextAsks, message);
      } catch (error) {
        anomalies.push(error instanceof Error ? error.message : String(error));
        return markStale('Invalid SOLO book update discarded');
      }
      this.bids = nextBids;
      this.asks = nextAsks;
      this.lastUpdateType = type;
      this.lastTimeMs = message.timeMs || this.lastTimeMs;
      if (this.isCrossed()) {
        anomalies.push('Order book is crossed after SOLO update');
        this.state = 'stale';
        changed = true;
        return finalize();
      }
      this.state = 'synced';
      changed = mutated || previousTime !== this.lastTimeMs || previousUpdate !== type;
      return finalize();
    }

    anomalies.push(`Unknown order book update type: ${String(type)}`);
    this.pendingBatch = null;
    if (this.state === 'synced') {
      this.state = 'stale';
      changed = true;
    }
    return finalize();
  }

  private applyDelta(bids: Map<number, BookLevel>, asks: Map<number, BookLevel>, message: BookMessage): boolean {
    let mutated = false;
    const bits = message.presenceBits;
    if (bits & BOOK_PRESENCE.BID) {
      const levels = this.normalizeLevels(message.bids, 'bid');
      if (this.upsertLevels(bids, levels)) mutated = true;
    }
    if (bits & BOOK_PRESENCE.ASK) {
      const levels = this.normalizeLevels(message.asks, 'ask');
      if (this.upsertLevels(asks, levels)) mutated = true;
    }
    return mutated;
  }

  private upsertLevels(book: Map<number, BookLevel>, levels: BookLevel[]): boolean {
    let mutated = false;
    for (const level of levels) {
      const key = priceToTicks(level.price, this.tickSize);
      if (level.size === 0) {
        if (book.delete(key)) mutated = true;
        continue;
      }
      const previous = book.get(key);
      if (
        !previous ||
        previous.price !== level.price ||
        previous.size !== level.size ||
        previous.orders !== level.orders ||
        previous.implicitSize !== level.implicitSize
      ) {
        book.set(key, level);
        mutated = true;
      }
    }
    return mutated;
  }

  private normalizeLevels(levels: BookInputLevel[] | undefined, side: 'bid' | 'ask'): BookLevel[] {
    if (!levels || levels.length === 0) return [];
    return levels.map((level, index) => {
      if (!Number.isFinite(level.price) || level.price <= 0) {
        throw new Error(`Invalid ${side} price at index ${index}: ${String(level.price)}`);
      }
      if (tickGridDistance(level.price, this.tickSize) > TICK_GRID_TOLERANCE) {
        throw new Error(`Off-tick ${side} price at index ${index}: ${level.price} (tick ${this.tickSize})`);
      }
      const safeSize = safeCount(level.size, `${side} size`);
      const orders = safeCount(level.orders, `${side} orders`);
      const implicitSize = safeCount(level.implicitSize, `${side} implicit size`);
      return {
        price: ticksToPrice(priceToTicks(level.price, this.tickSize), this.tickSize, this.precision),
        size: safeSize,
        orders,
        implicitSize,
      };
    });
  }

  private isCrossed(): boolean {
    if (this.bids.size === 0 || this.asks.size === 0) return false;
    const bestBid = Math.max(...this.bids.keys());
    const bestAsk = Math.min(...this.asks.keys());
    return bestBid >= bestAsk;
  }

  private sortedLevels(book: Map<number, BookLevel>, descending: boolean): BookLevel[] {
    const keys = [...book.keys()].sort((a, b) => (descending ? b - a : a - b));
    return keys.map((key) => ({ ...(book.get(key) as BookLevel) }));
  }
}
