import type {
  Aggressor,
  MboActivityBucket,
  MboActivityCell,
  MboFlowSignal,
  MboLevel,
  MboLevelActivity,
  MboOrder,
  MboOrderEvent,
  MboSide,
  MboSnapshot,
  MboSnapshotFrame,
} from './types.js';

const ACTIVITY_WINDOW_MS = 5000;
const TRADE_WINDOW_MS = 2000;
const REFILL_WINDOW_MS = 5000;
// 48 hours of 1-second buckets retained in memory.
const MAX_ACTIVITY_BUCKETS = 172800;
const BUCKET_MS = 1000;

function normalizePrice(price: number): number {
  return Number(price.toPrecision(12));
}

function parsePriority(value: string): bigint {
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

function compareOrders(a: MboOrder, b: MboOrder): number {
  const pa = parsePriority(a.priority);
  const pb = parsePriority(b.priority);
  if (pa < pb) return -1;
  if (pa > pb) return 1;
  if (a.orderId < b.orderId) return -1;
  if (a.orderId > b.orderId) return 1;
  return 0;
}

function emptyActivityCell(price: number, lastAtMs = 0): MboActivityCell {
  return {
    price,
    bidAddedSize: 0,
    bidRemovedSize: 0,
    bidConsumedSize: 0,
    bidPulledSize: 0,
    bidRefillCount: 0,
    askAddedSize: 0,
    askRemovedSize: 0,
    askConsumedSize: 0,
    askPulledSize: 0,
    askRefillCount: 0,
    buyVolume: 0,
    sellVolume: 0,
    unknownVolume: 0,
    trades: 0,
    lastAtMs,
  };
}

interface RecentTrade {
  timeMs: number;
  size: number;
  remainingSize: number;
  aggressor: Aggressor;
}

interface LevelActivityState {
  side: MboSide;
  price: number;
  windowStartMs: number;
  addedSize: number;
  addedOrders: number;
  removedSize: number;
  removedOrders: number;
  changedOrders: number;
  consumedSize: number;
  pulledSize: number;
  refillCount: number;
  lastEventType?: MboLevelActivity['lastEventType'];
  lastEventAtMs?: number;
  lastRemovalAtMs?: number;
}

interface PendingRemoval {
  side: MboSide;
  price: number;
  timeMs: number;
  remainingSize: number;
  bucketTime: number;
  activity: LevelActivityState;
  activityWindowStartMs: number;
}

export interface MboViewOptions {
  levels?: number;
  depthTicks?: number;
  /** Maximum FIFO orders returned per price level (default 12, clamped 1..500). */
  orders?: number;
  tickSize?: number;
  nowMs?: number;
}

function numberIsFinite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value);
}

/**
 * Order-by-order (MBO / Depth by Order) book with server-side activity analytics.
 * Orders are keyed by exchange order id and indexed by side + price level.
 * FIFO priority is stored as a decimal string and compared as BigInt.
 */
export class MboBookEngine {
  private symbol = '';
  private exchange = '';
  private sequence?: string;
  private lastUpdateMs?: number;
  private readonly orders = new Map<string, MboOrder>();
  private readonly levels: Record<MboSide, Map<number, Map<string, MboOrder>>> = {
    buy: new Map(),
    sell: new Map(),
  };
  private anomalies = 0;
  private readonly recentTrades = new Map<number, RecentTrade[]>();
  private readonly pendingRemovals: PendingRemoval[] = [];
  private readonly levelActivity = new Map<string, LevelActivityState>();
  private readonly activityBuckets = new Map<number, Map<number, MboActivityCell>>();
  private readonly dirtyActivityBuckets = new Set<number>();
  private flowListener?: (signal: MboFlowSignal) => void;

  /** Register a normalized order-flow observer (used by the heatmap engine). */
  setFlowListener(listener: ((signal: MboFlowSignal) => void) | undefined): void {
    this.flowListener = listener;
  }

  private emitFlow(signal: MboFlowSignal): void {
    if (!this.flowListener) return;
    try {
      this.flowListener(signal);
    } catch {
      // Analytics observers must never break book processing.
    }
  }

  setMarket(symbol: string, exchange: string): void {
    if (this.symbol && (this.symbol !== symbol || this.exchange !== exchange)) {
      this.resetAll();
    }
    this.symbol = symbol;
    this.exchange = exchange;
  }

  getSymbol(): string {
    return this.symbol;
  }

  getExchange(): string {
    return this.exchange;
  }

  getSequence(): string | undefined {
    return this.sequence;
  }

  setSequence(sequence: string | undefined): void {
    if (sequence !== undefined) this.sequence = sequence;
  }

  getOrdersCount(): number {
    return this.orders.size;
  }

  getLevelsCount(): number {
    return this.levels.buy.size + this.levels.sell.size;
  }

  getAnomalyCount(): number {
    return this.anomalies;
  }

  /** Total resting size per price across bids and asks, sorted by price ascending. */
  getAggregatedLevels(): Array<{ price: number; bid: number; ask: number }> {
    const byPrice = new Map<number, { price: number; bid: number; ask: number }>();
    const addSide = (side: MboSide, map: Map<number, Map<string, MboOrder>>) => {
      for (const [price, orders] of map) {
        let total = 0;
        for (const order of orders.values()) total += order.size;
        if (total <= 0) continue;
        let entry = byPrice.get(price);
        if (!entry) {
          entry = { price, bid: 0, ask: 0 };
          byPrice.set(price, entry);
        }
        if (side === 'buy') entry.bid = total;
        else entry.ask = total;
      }
    };
    addSide('buy', this.levels.buy);
    addSide('sell', this.levels.sell);
    return [...byPrice.values()].sort((a, b) => a.price - b.price);
  }

  getLastUpdateMs(): number | undefined {
    return this.lastUpdateMs;
  }

  /** Clear the live book while keeping activity-bucket history for footprint overlays. */
  clear(): void {
    this.orders.clear();
    this.levels.buy.clear();
    this.levels.sell.clear();
    this.recentTrades.clear();
    this.pendingRemovals.length = 0;
    this.levelActivity.clear();
    this.sequence = undefined;
  }

  /** Full reset including accumulated activity analytics (market/instrument change). */
  resetAll(): void {
    this.clear();
    this.activityBuckets.clear();
    this.dirtyActivityBuckets.clear();
    this.lastUpdateMs = undefined;
    this.anomalies = 0;
  }

  /** Replace the book from decoded snapshot frames, then replay buffered updates. */
  loadSnapshot(
    frames: MboSnapshotFrame[],
    sequence: string | undefined,
    bufferedUpdates: MboOrderEvent[] = [],
    timeMs?: number,
    symbol?: string,
    exchange?: string,
  ): void {
    this.clear();
    if (symbol) this.symbol = symbol;
    if (exchange) this.exchange = exchange;
    for (const frame of frames) {
      if (!frame || !Array.isArray(frame.orders)) continue;
      if (!Number.isFinite(frame.price) || frame.price <= 0) continue;
      if (frame.side !== 'buy' && frame.side !== 'sell') continue;
      const price = normalizePrice(frame.price);
      for (const entry of frame.orders) {
        if (!entry || typeof entry.orderId !== 'string' || !entry.orderId) continue;
        if (!Number.isFinite(entry.size) || entry.size <= 0) continue;
        const order: MboOrder = {
          orderId: entry.orderId,
          side: frame.side,
          price,
          size: Math.floor(entry.size),
          priority: entry.priority ?? '0',
        };
        this.removeInternal(order.orderId);
        this.insert(order);
      }
    }
    this.sequence = sequence;
    if (numberIsFinite(timeMs)) this.lastUpdateMs = timeMs;
    if (bufferedUpdates.length > 0) this.applyUpdates(bufferedUpdates, undefined, timeMs);
  }

  /** Feed a live trade for passive-consumption attribution and activity buckets. */
  recordTrade(trade: { timeMs: number; price: number; size: number; aggressor: Aggressor }): void {
    if (!trade || !Number.isFinite(trade.timeMs) || trade.timeMs <= 0) return;
    if (!Number.isFinite(trade.price) || trade.price <= 0) return;
    if (!Number.isFinite(trade.size) || trade.size <= 0) return;
    const price = normalizePrice(trade.price);
    const size = Math.floor(trade.size);
    const roll = this.recentTrades.get(price) ?? [];
    const tradeEntry: RecentTrade = {
      timeMs: trade.timeMs,
      size,
      remainingSize: size,
      aggressor: trade.aggressor ?? 'unknown',
    };
    roll.push(tradeEntry);
    const pruneBefore = trade.timeMs - ACTIVITY_WINDOW_MS;
    while (roll.length > 0 && roll[0].timeMs < pruneBefore) roll.shift();
    this.recentTrades.set(price, roll);
    this.prunePendingRemovals(trade.timeMs);
    // If an order deletion/reduction arrived just before its fill print, move
    // the matched size from pulled to consumed and decrement the trade's
    // remaining size so a later order event cannot consume it twice.
    this.reclassifyPendingRemovals(price, trade.timeMs, tradeEntry);

    const bucketTime = Math.floor(trade.timeMs / BUCKET_MS) * (BUCKET_MS / 1000);
    const cell = this.getActivityCell(bucketTime, price, trade.timeMs);
    if (trade.aggressor === 'buy') cell.buyVolume += Math.floor(trade.size);
    else if (trade.aggressor === 'sell') cell.sellVolume += Math.floor(trade.size);
    else cell.unknownVolume += Math.floor(trade.size);
    cell.trades += 1;
    cell.lastAtMs = trade.timeMs;
    this.markActivityDirty(bucketTime);
    this.lastUpdateMs = Math.max(this.lastUpdateMs ?? 0, trade.timeMs);
  }

  /** Apply live order events. Returns the number of events that changed the book. */
  applyUpdates(updates: MboOrderEvent[], sequence?: string, timeMs?: number): number {
    const eventTime = numberIsFinite(timeMs) ? timeMs : this.lastUpdateMs ?? Date.now();
    this.prunePendingRemovals(eventTime);
    let changed = 0;
    for (const update of Array.isArray(updates) ? updates : []) {
      if (!update || typeof update.orderId !== 'string' || !update.orderId) {
        this.anomalies += 1;
        continue;
      }
      const side = update.side;
      if (side !== 'buy' && side !== 'sell') {
        this.anomalies += 1;
        continue;
      }
      if (update.updateType === 'delete') {
        const existing = this.orders.get(update.orderId);
        if (!existing) {
          this.anomalies += 1;
          continue;
        }
        const removedSize = existing.size;
        const consumed = this.consumeRecentTrades(existing.price, removedSize, eventTime, existing.side);
        const pulled = Math.max(0, removedSize - consumed);
        const bucketTime = Math.floor(eventTime / BUCKET_MS) * (BUCKET_MS / 1000);
        const cell = this.getActivityCell(bucketTime, existing.price, eventTime);
        if (existing.side === 'buy') {
          cell.bidRemovedSize += removedSize;
          cell.bidConsumedSize += consumed;
          cell.bidPulledSize += pulled;
        } else {
          cell.askRemovedSize += removedSize;
          cell.askConsumedSize += consumed;
          cell.askPulledSize += pulled;
        }
        cell.lastAtMs = eventTime;
        const activity = this.getOrCreateLevelActivity(existing.side, existing.price, eventTime);
        activity.removedOrders += 1;
        activity.removedSize += removedSize;
        activity.consumedSize += consumed;
        activity.pulledSize += pulled;
        activity.lastEventType = consumed > 0 ? 'consume' : 'pull';
        activity.lastEventAtMs = eventTime;
        activity.lastRemovalAtMs = eventTime;
        this.addPendingRemoval(existing.side, existing.price, pulled, eventTime, bucketTime, activity);
        this.markActivityDirty(bucketTime);
        this.emitFlow({
          timeMs: eventTime,
          side: existing.side,
          price: existing.price,
          ...(consumed > 0 ? { consumedDelta: consumed } : {}),
          ...(pulled > 0 ? { pulledDelta: pulled } : {}),
          eventType: consumed > 0 ? 'consume' : 'pull',
        });
        this.removeInternal(update.orderId);
        changed += 1;
        continue;
      }
      if (!Number.isFinite(update.price) || update.price <= 0) {
        this.anomalies += 1;
        continue;
      }
      if (!Number.isFinite(update.size) || update.size <= 0) {
        this.anomalies += 1;
        continue;
      }
      const existing = this.orders.get(update.orderId);
      if (update.updateType === 'change' && !existing) {
        // A missing change can happen if a snapshot boundary differed; treating
        // it as a new order is safer than silently losing displayed liquidity.
        this.anomalies += 1;
      }
      const price = normalizePrice(update.price);
      const size = Math.floor(update.size);
      const bucketTime = Math.floor(eventTime / BUCKET_MS) * (BUCKET_MS / 1000);
      if (existing) {
        if (existing.side === side && existing.price === price) {
          const diff = size - existing.size;
          const activity = this.getOrCreateLevelActivity(side, price, eventTime);
          activity.changedOrders += 1;
          const cell = this.getActivityCell(bucketTime, price, eventTime);
          cell.lastAtMs = eventTime;
          if (diff > 0) {
            const refill =
              activity.lastRemovalAtMs !== undefined &&
              eventTime - activity.lastRemovalAtMs <= REFILL_WINDOW_MS;
            activity.addedSize += diff;
            if (side === 'buy') cell.bidAddedSize += diff;
            else cell.askAddedSize += diff;
            if (refill) {
              activity.refillCount += 1;
              activity.lastEventType = 'refill';
              if (side === 'buy') cell.bidRefillCount += 1;
              else cell.askRefillCount += 1;
            } else {
              activity.lastEventType = 'change';
            }
            this.emitFlow({
              timeMs: eventTime,
              side,
              price,
              addedDelta: diff,
              refill,
              eventType: refill ? 'refill' : 'add',
            });
          } else if (diff < 0) {
            const removed = -diff;
            // A CHANGE with reduced size can be a partial fill or a cancel; use
            // the trade tape the same way as a DELETE to separate the two.
            const consumed = this.consumeRecentTrades(price, removed, eventTime, side);
            const pulled = Math.max(0, removed - consumed);
            activity.removedSize += removed;
            activity.consumedSize += consumed;
            activity.pulledSize += pulled;
            activity.lastRemovalAtMs = eventTime;
            if (side === 'buy') {
              cell.bidRemovedSize += removed;
              cell.bidConsumedSize += consumed;
              cell.bidPulledSize += pulled;
            } else {
              cell.askRemovedSize += removed;
              cell.askConsumedSize += consumed;
              cell.askPulledSize += pulled;
            }
            activity.lastEventType = consumed > 0 ? 'consume' : 'pull';
            this.addPendingRemoval(side, price, pulled, eventTime, bucketTime, activity);
            this.emitFlow({
              timeMs: eventTime,
              side,
              price,
              ...(consumed > 0 ? { consumedDelta: consumed } : {}),
              ...(pulled > 0 ? { pulledDelta: pulled } : {}),
              eventType: consumed > 0 ? 'consume' : 'pull',
            });
          } else {
            activity.lastEventType = 'change';
          }
          activity.lastEventAtMs = eventTime;
          this.markActivityDirty(bucketTime);
        } else {
          // Price/side move: treat as removal at the old level and add at the new one.
          const oldActivity = this.getOrCreateLevelActivity(existing.side, existing.price, eventTime);
          oldActivity.removedSize += existing.size;
          oldActivity.pulledSize += existing.size;
          oldActivity.removedOrders += 1;
          oldActivity.lastEventType = 'pull';
          oldActivity.lastEventAtMs = eventTime;
          oldActivity.lastRemovalAtMs = eventTime;
          this.emitFlow({
            timeMs: eventTime,
            side: existing.side,
            price: existing.price,
            pulledDelta: existing.size,
            eventType: 'pull',
          });
          const oldCell = this.getActivityCell(bucketTime, existing.price, eventTime);
          oldCell.lastAtMs = eventTime;
          if (existing.side === 'buy') {
            oldCell.bidRemovedSize += existing.size;
            oldCell.bidPulledSize += existing.size;
          } else {
            oldCell.askRemovedSize += existing.size;
            oldCell.askPulledSize += existing.size;
          }
          this.recordAddition(side, price, size, eventTime, bucketTime);
        }
      } else {
        this.recordAddition(side, price, size, eventTime, bucketTime);
      }
      this.removeInternal(update.orderId);
      this.insert({
        orderId: update.orderId,
        side,
        price,
        size,
        priority: update.priority ?? '0',
      });
      changed += 1;
    }
    if (sequence !== undefined) this.sequence = sequence;
    if (numberIsFinite(timeMs)) this.lastUpdateMs = timeMs;
    return changed;
  }

  getSnapshot(options: MboViewOptions = {}, state: MboSnapshot['state'] = 'synced', detail?: string): MboSnapshot {
    const tickSize = Number(options.tickSize);
    const depthTicks = Number(options.depthTicks);
    const hasDepthWindow =
      Number.isFinite(tickSize) && tickSize > 0 && Number.isFinite(depthTicks) && depthTicks > 0;
    const maxDistance = hasDepthWindow ? depthTicks * tickSize : null;
    const maxLevels =
      Number.isFinite(Number(options.levels)) && Number(options.levels) > 0
        ? Math.max(1, Math.floor(Number(options.levels)))
        : 20;
    const maxOrders =
      Number.isFinite(Number(options.orders)) && Number(options.orders) > 0
        ? Math.max(1, Math.min(500, Math.floor(Number(options.orders))))
        : 12;
    const nowMs = numberIsFinite(options.nowMs)
      ? options.nowMs
      : numberIsFinite(this.lastUpdateMs)
        ? this.lastUpdateMs
        : Date.now();

    const buildSide = (side: MboSide, descending: boolean): MboLevel[] => {
      const levelsMap = this.levels[side];
      let prices = [...levelsMap.keys()];
      if (prices.length === 0) return [];
      prices.sort((a, b) => (descending ? b - a : a - b));
      if (hasDepthWindow && maxDistance !== null) {
        const best = prices[0];
        prices = prices.filter((price) =>
          descending ? price >= best - maxDistance - 1e-9 : price <= best + maxDistance + 1e-9,
        );
      }
      prices = prices.slice(0, maxLevels);
      return prices.map((price) => {
        const levelOrders = [...(levelsMap.get(price)?.values() ?? [])].sort(compareOrders);
        let total = 0;
        let largest = 0;
        for (const order of levelOrders) {
          total += order.size;
          if (order.size > largest) largest = order.size;
        }
        const largestOrders = [...levelOrders]
          .sort((a, b) => b.size - a.size || compareOrders(a, b))
          .slice(0, 4)
          .map((order) => ({ ...order }));
        const activity = this.buildLevelActivity(side, price, largest, nowMs);
        const truncated = levelOrders.length > maxOrders;
        return {
          price,
          size: total,
          orderCount: levelOrders.length,
          orders: levelOrders.slice(0, maxOrders).map((order) => ({ ...order })),
          ...(truncated ? { ordersTruncated: true } : {}),
          largestOrders,
          ...(activity ? { activity } : {}),
        };
      });
    };

    return {
      symbol: this.symbol,
      exchange: this.exchange,
      state,
      ...(this.sequence !== undefined ? { sequence: this.sequence } : {}),
      ...(this.lastUpdateMs !== undefined ? { lastUpdateMs: this.lastUpdateMs } : {}),
      ordersCount: this.orders.size,
      bids: buildSide('buy', true),
      asks: buildSide('sell', false),
      ...(detail ? { detail } : {}),
    };
  }

  /** 1-second-bucketed MBO activity history for Footprint absorption/exhaustion overlays. */
  getActivityBuckets(fromSec = 0, toSec = Number.POSITIVE_INFINITY): MboActivityBucket[] {
    const result: MboActivityBucket[] = [];
    for (const time of [...this.activityBuckets.keys()].sort((a, b) => a - b)) {
      if (time < fromSec || time > toSec) continue;
      const bucket = this.buildActivityBucket(time);
      if (bucket && bucket.levels.length > 0) result.push(bucket);
    }
    return result;
  }

  takeDirtyActivityBuckets(): MboActivityBucket[] {
    if (this.dirtyActivityBuckets.size === 0) return [];
    const times = [...this.dirtyActivityBuckets].sort((a, b) => a - b);
    this.dirtyActivityBuckets.clear();
    const result: MboActivityBucket[] = [];
    for (const time of times) {
      const bucket = this.buildActivityBucket(time);
      if (bucket && bucket.levels.length > 0) result.push(bucket);
    }
    return result;
  }

  private buildActivityBucket(time: number): MboActivityBucket | null {
    const cells = this.activityBuckets.get(time);
    if (!cells || cells.size === 0) return null;
    return {
      time,
      levels: [...cells.keys()]
        .sort((a, b) => a - b)
        .map((price) => ({ ...(cells.get(price) as MboActivityCell) })),
    };
  }

  private recordAddition(side: MboSide, price: number, size: number, eventTime: number, bucketTime: number): void {
    const activity = this.getOrCreateLevelActivity(side, price, eventTime);
    const cell = this.getActivityCell(bucketTime, price, eventTime);
    activity.addedOrders += 1;
    activity.addedSize += size;
    const refill =
      activity.lastRemovalAtMs !== undefined && eventTime - activity.lastRemovalAtMs <= REFILL_WINDOW_MS;
    if (refill) {
      activity.refillCount += 1;
      activity.lastEventType = 'refill';
      if (side === 'buy') cell.bidRefillCount += 1;
      else cell.askRefillCount += 1;
    } else {
      activity.lastEventType = 'add';
    }
    activity.lastEventAtMs = eventTime;
    if (side === 'buy') cell.bidAddedSize += size;
    else cell.askAddedSize += size;
    cell.lastAtMs = eventTime;
    this.markActivityDirty(bucketTime);
    this.emitFlow({
      timeMs: eventTime,
      side,
      price,
      addedDelta: size,
      refill,
      eventType: refill ? 'refill' : 'add',
    });
  }

  private buildLevelActivity(
    side: MboSide,
    price: number,
    largestOrderSize: number,
    nowMs: number,
  ): MboLevelActivity | undefined {
    const state = this.levelActivity.get(`${side}:${price}`);
    if (!state) return undefined;
    if (nowMs - state.windowStartMs > ACTIVITY_WINDOW_MS) return undefined;
    let buyVolume = 0;
    let sellVolume = 0;
    const trades = this.recentTrades.get(price) ?? [];
    const fromMs = nowMs - ACTIVITY_WINDOW_MS;
    for (const trade of trades) {
      if (trade.timeMs < fromMs || trade.timeMs > nowMs) continue;
      if (trade.aggressor === 'buy') buyVolume += trade.size;
      else if (trade.aggressor === 'sell') sellVolume += trade.size;
    }
    return {
      windowMs: ACTIVITY_WINDOW_MS,
      addedSize: state.addedSize,
      addedOrders: state.addedOrders,
      removedSize: state.removedSize,
      removedOrders: state.removedOrders,
      changedOrders: state.changedOrders,
      consumedSize: state.consumedSize,
      pulledSize: state.pulledSize,
      pullRatio:
        state.pulledSize + state.consumedSize > 0
          ? state.pulledSize / (state.pulledSize + state.consumedSize)
          : 0,
      refillCount: state.refillCount,
      largestOrderSize,
      buyVolume,
      sellVolume,
      ...(state.lastEventType ? { lastEventType: state.lastEventType } : {}),
      ...(state.lastEventAtMs !== undefined ? { lastEventAtMs: state.lastEventAtMs } : {}),
    };
  }

  private addPendingRemoval(
    side: MboSide,
    price: number,
    size: number,
    eventTime: number,
    bucketTime: number,
    activity: LevelActivityState,
  ): void {
    if (size <= 0) return;
    if (this.pendingRemovals.length >= 4096) {
      this.pendingRemovals.splice(0, this.pendingRemovals.length - 4095);
    }
    this.pendingRemovals.push({
      side,
      price,
      timeMs: eventTime,
      remainingSize: size,
      bucketTime,
      activity,
      activityWindowStartMs: activity.windowStartMs,
    });
  }

  private prunePendingRemovals(referenceTimeMs: number): void {
    for (let i = this.pendingRemovals.length - 1; i >= 0; i -= 1) {
      const pending = this.pendingRemovals[i];
      if (pending.remainingSize <= 0 || referenceTimeMs - pending.timeMs > TRADE_WINDOW_MS) {
        this.pendingRemovals.splice(i, 1);
      }
    }
  }

  private reclassifyPendingRemovals(price: number, tradeTimeMs: number, trade: RecentTrade): void {
    if (trade.remainingSize <= 0 || this.pendingRemovals.length === 0) return;
    const expectedSide: MboSide | null =
      trade.aggressor === 'buy' ? 'sell' : trade.aggressor === 'sell' ? 'buy' : null;
    for (const pending of this.pendingRemovals) {
      if (trade.remainingSize <= 0) break;
      if (pending.remainingSize <= 0 || pending.price !== price) continue;
      if (expectedSide && pending.side !== expectedSide) continue;
      const age = tradeTimeMs - pending.timeMs;
      if (age < -1000 || age > TRADE_WINDOW_MS) continue;
      const take = Math.min(pending.remainingSize, trade.remainingSize);
      pending.remainingSize -= take;
      trade.remainingSize -= take;
      const bucket = this.activityBuckets.get(pending.bucketTime);
      const cell = bucket?.get(price);
      if (cell) {
        if (pending.side === 'buy') {
          cell.bidPulledSize = Math.max(0, cell.bidPulledSize - take);
          cell.bidConsumedSize += take;
        } else {
          cell.askPulledSize = Math.max(0, cell.askPulledSize - take);
          cell.askConsumedSize += take;
        }
        cell.lastAtMs = Math.max(cell.lastAtMs, tradeTimeMs);
        this.markActivityDirty(pending.bucketTime);
      }
      if (pending.activity.windowStartMs === pending.activityWindowStartMs) {
        pending.activity.pulledSize = Math.max(0, pending.activity.pulledSize - take);
        pending.activity.consumedSize += take;
        if (pending.activity.lastEventType === 'pull') {
          pending.activity.lastEventType = 'consume';
        }
      }
      this.emitFlow({
        timeMs: tradeTimeMs,
        side: pending.side,
        price: pending.price,
        consumedDelta: take,
        pulledDelta: -take,
        eventType: 'reclassify',
      });
    }
    for (let i = this.pendingRemovals.length - 1; i >= 0; i -= 1) {
      if (this.pendingRemovals[i].remainingSize <= 0) this.pendingRemovals.splice(i, 1);
    }
  }

  private consumeRecentTrades(
    price: number,
    wantedSize: number,
    eventTime: number,
    side: MboSide,
  ): number {
    if (wantedSize <= 0) return 0;
    const trades = this.recentTrades.get(price);
    if (!trades || trades.length === 0) return 0;
    const expectedAggressor: Aggressor = side === 'buy' ? 'sell' : 'buy';
    let consumed = 0;
    for (const trade of trades) {
      if (consumed >= wantedSize) break;
      if (trade.remainingSize <= 0) continue;
      const age = eventTime - trade.timeMs;
      if (age < -1000 || age > TRADE_WINDOW_MS) continue;
      if (trade.aggressor !== expectedAggressor && trade.aggressor !== 'unknown') continue;
      const take = Math.min(trade.remainingSize, wantedSize - consumed);
      trade.remainingSize -= take;
      consumed += take;
    }
    return consumed;
  }

  private getOrCreateLevelActivity(side: MboSide, price: number, eventTime: number): LevelActivityState {
    const key = `${side}:${price}`;
    let activity = this.levelActivity.get(key);
    if (!activity) {
      activity = {
        side,
        price,
        windowStartMs: eventTime,
        addedSize: 0,
        addedOrders: 0,
        removedSize: 0,
        removedOrders: 0,
        changedOrders: 0,
        consumedSize: 0,
        pulledSize: 0,
        refillCount: 0,
      };
      this.levelActivity.set(key, activity);
    } else if (eventTime - activity.windowStartMs > ACTIVITY_WINDOW_MS || eventTime < activity.windowStartMs) {
      activity.windowStartMs = eventTime;
      activity.addedSize = 0;
      activity.addedOrders = 0;
      activity.removedSize = 0;
      activity.removedOrders = 0;
      activity.changedOrders = 0;
      activity.consumedSize = 0;
      activity.pulledSize = 0;
      activity.refillCount = 0;
      activity.lastEventType = undefined;
      activity.lastEventAtMs = undefined;
      activity.lastRemovalAtMs = undefined;
    }
    return activity;
  }

  private getActivityCell(bucketTime: number, price: number, timeMs: number): MboActivityCell {
    let bucket = this.activityBuckets.get(bucketTime);
    if (!bucket) {
      bucket = new Map();
      this.activityBuckets.set(bucketTime, bucket);
      while (this.activityBuckets.size > MAX_ACTIVITY_BUCKETS) {
        const oldest = this.activityBuckets.keys().next().value as number | undefined;
        if (oldest === undefined || oldest === bucketTime) break;
        this.activityBuckets.delete(oldest);
        this.dirtyActivityBuckets.delete(oldest);
      }
    }
    let cell = bucket.get(price);
    if (!cell) {
      cell = emptyActivityCell(price, timeMs);
      bucket.set(price, cell);
    }
    return cell;
  }

  private markActivityDirty(bucketTime: number): void {
    this.dirtyActivityBuckets.add(bucketTime);
  }

  private insert(order: MboOrder): void {
    this.orders.set(order.orderId, order);
    let level = this.levels[order.side].get(order.price);
    if (!level) {
      level = new Map();
      this.levels[order.side].set(order.price, level);
    }
    level.set(order.orderId, order);
  }

  private removeInternal(orderId: string): MboOrder | undefined {
    const existing = this.orders.get(orderId);
    if (!existing) return undefined;
    this.orders.delete(orderId);
    const levelsMap = this.levels[existing.side];
    const level = levelsMap.get(existing.price);
    if (level) {
      level.delete(orderId);
      if (level.size === 0) levelsMap.delete(existing.price);
    }
    return existing;
  }
}

