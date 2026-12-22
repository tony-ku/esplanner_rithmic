import { priceToTicks } from './price.js';
import type { Aggressor, Instrument, MboFlowSignal, MboSide, Trade } from './types.js';

export const HEATMAP_BUCKET_MS = 250;
/**
 * Server-side recording band around the current market (each side). Wider than
 * the maximum client display depth (80 ticks) so historical columns already
 * contain real values across the displayed band while prices move; cells outside
 * a bucket's band are carried forward by the renderer when needed.
 */
export const HEATMAP_RECORD_DEPTH_TICKS = 160;
export const HEATMAP_DEFAULT_MEMORY_MS = 15 * 60 * 1000;
const HEATMAP_CYCLE_WINDOW_MS = 5000;
/** Allowed column widths when serving recent snapshots and historical pages. */
export const HEATMAP_TARGET_MS = [250, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000] as const;
/** Maximum time span in one older-history page (matches the 2-hour zoom-out horizon). */
export const HEATMAP_MAX_HISTORY_PAGE_MS = 2 * 60 * 60 * 1000;

export function normalizeHeatmapTargetMs(value: unknown, fallback = 1000): number {
  const n = Math.floor(Number(value));
  return (HEATMAP_TARGET_MS as readonly number[]).includes(n) ? n : fallback;
}

export type HeatmapSource = 'mbo' | 'l2';

export interface HeatmapLevel {
  price: number;
  bid: number;
  ask: number;
}

export interface HeatmapTradeCell {
  price: number;
  buy: number;
  sell: number;
  unknown: number;
  trades: number;
}

export interface HeatmapFlowCell {
  price: number;
  bidConsumed: number;
  bidReplenished: number;
  bidPulled: number;
  bidCycles: number;
  askConsumed: number;
  askReplenished: number;
  askPulled: number;
  askCycles: number;
}

export interface HeatmapBucket {
  /** Bucket open time, UTC epoch milliseconds. */
  timeMs: number;
  /** Width represented by this bucket (250 ms live, larger when aggregated for backfill). */
  durationMs: number;
  source: HeatmapSource;
  /** Recorded price band for this bucket: prices inside are known (absent = zero). */
  bandLow?: number;
  bandHigh?: number;
  /** Last traded price recorded in this bucket (absent if no trades occurred). */
  lastTradePrice?: number;
  /** Full sparse liquidity snapshot at the end of the bucket, sorted by price. */
  levels: HeatmapLevel[];
  /** Aggressive trade volume by price for this bucket. */
  trades: HeatmapTradeCell[];
  /** MBO consumption/replenishment features by price (empty for L2 buckets). */
  flow: HeatmapFlowCell[];
}

export interface HeatmapLiquiditySample {
  source: HeatmapSource;
  levels: HeatmapLevel[];
  /** Inclusive price interval that was captured (outside it liquidity is unknown). */
  bandLow?: number;
  bandHigh?: number;
}

export interface HeatmapMemoryCoverage {
  bucketMs: number;
  count: number;
  fromMs?: number;
  toMs?: number;
  openBucketMs?: number;
}

interface MutableTradeCell {
  price: number;
  buy: number;
  sell: number;
  unknown: number;
  trades: number;
}

interface CycleState {
  pendingConsumed: number;
  lastConsumedAtMs: number;
}

function finitePositive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizePriceValue(price: number): number {
  return Number(price.toPrecision(12));
}

function cloneBucket(bucket: HeatmapBucket): HeatmapBucket {
  return {
    timeMs: bucket.timeMs,
    durationMs: bucket.durationMs,
    source: bucket.source,
    ...(bucket.bandLow !== undefined ? { bandLow: bucket.bandLow } : {}),
    ...(bucket.bandHigh !== undefined ? { bandHigh: bucket.bandHigh } : {}),
    ...(bucket.lastTradePrice !== undefined ? { lastTradePrice: bucket.lastTradePrice } : {}),
    levels: bucket.levels.map((level) => ({ ...level })),
    trades: bucket.trades.map((cell) => ({ ...cell })),
    flow: bucket.flow.map((cell) => ({ ...cell })),
  };
}

export interface HeatmapEngineOptions {
  bucketMs?: number;
  maxMemoryMs?: number;
  cycleWindowMs?: number;
}

/**
 * Aggregates live trades and visible liquidity into compact time buckets for
 * the Heatmap chart. Liquidity comes from MBO when synced, otherwise from the
 * aggregated L2 book. MBO flow signals are folded into per-price consumption,
 * replenishment and refill-cycle features.
 */
export class HeatmapEngine {
  readonly bucketMs: number;
  private readonly maxMemoryMs: number;
  private readonly cycleWindowMs: number;
  private instrument?: Instrument;
  private instrumentKey = '';
  private tickSize = 0.25;
  private openTimeMs: number | null = null;
  private readonly openTrades = new Map<number, MutableTradeCell>();
  private readonly openFlow = new Map<number, HeatmapFlowCell>();
  private readonly buckets = new Map<number, HeatmapBucket>();
  private readonly cycleStates = new Map<string, CycleState>();
  private lastTickIndex: number | null = null;
  private lastTickSide: 'buy' | 'sell' | null = null;
  private openLastTradePrice: number | null = null;
  private openLastTradeAtMs = -Infinity;

  constructor(options: HeatmapEngineOptions = {}) {
    this.bucketMs =
      Number.isFinite(Number(options.bucketMs)) && Number(options.bucketMs) > 0
        ? Math.max(50, Math.floor(Number(options.bucketMs)))
        : HEATMAP_BUCKET_MS;
    this.maxMemoryMs =
      Number.isFinite(Number(options.maxMemoryMs)) && Number(options.maxMemoryMs) >= this.bucketMs
        ? Math.floor(Number(options.maxMemoryMs))
        : HEATMAP_DEFAULT_MEMORY_MS;
    this.cycleWindowMs =
      Number.isFinite(Number(options.cycleWindowMs)) && Number(options.cycleWindowMs) > 0
        ? Math.floor(Number(options.cycleWindowMs))
        : HEATMAP_CYCLE_WINDOW_MS;
  }

  setInstrument(instrument: Instrument | undefined): boolean {
    const key = instrument
      ? `${instrument.symbol}/${instrument.exchange}/${instrument.tickSize}`
      : '';
    if (key === this.instrumentKey) return false;
    this.instrumentKey = key;
    this.instrument = instrument;
    this.tickSize =
      instrument && Number.isFinite(Number(instrument.tickSize)) && Number(instrument.tickSize) > 0
        ? Number(instrument.tickSize)
        : 0.25;
    this.reset();
    return true;
  }

  getInstrument(): Instrument | undefined {
    return this.instrument;
  }

  reset(): void {
    this.openTimeMs = null;
    this.openTrades.clear();
    this.openFlow.clear();
    this.buckets.clear();
    this.cycleStates.clear();
    this.lastTickIndex = null;
    this.lastTickSide = null;
    this.openLastTradePrice = null;
    this.openLastTradeAtMs = -Infinity;
  }

  /** Clear pending consumption/replenishment attribution without dropping stored buckets. */
  resetFlowTracking(): void {
    this.cycleStates.clear();
    this.openFlow.clear();
  }

  getMemoryCoverage(): HeatmapMemoryCoverage {
    const times = [...this.buckets.keys()].sort((a, b) => a - b);
    return {
      bucketMs: this.bucketMs,
      count: times.length,
      ...(times.length > 0
        ? {
            fromMs: times[0],
            toMs: (this.buckets.get(times[times.length - 1])?.timeMs ?? times[times.length - 1]) + this.bucketMs,
          }
        : {}),
      ...(this.openTimeMs !== null ? { openBucketMs: this.openTimeMs } : {}),
    };
  }

  getBuckets(fromMs = 0, toMs = Number.POSITIVE_INFINITY): HeatmapBucket[] {
    const from = Number.isFinite(Number(fromMs)) ? Number(fromMs) : 0;
    const to = Number.isFinite(Number(toMs)) ? Number(toMs) : Number.POSITIVE_INFINITY;
    const out: HeatmapBucket[] = [];
    for (const bucket of this.buckets.values()) {
      if (bucket.timeMs < from || bucket.timeMs >= to) continue;
      out.push(cloneBucket(bucket));
    }
    return out.sort((a, b) => a.timeMs - b.timeMs);
  }

  private ensureOpen(timeMs: number): number {
    const bucketTime = Math.floor(timeMs / this.bucketMs) * this.bucketMs;
    if (this.openTimeMs === null) this.openTimeMs = bucketTime;
    return this.openTimeMs;
  }

  private classify(price: number, aggressor: Aggressor | undefined): 'buy' | 'sell' | 'unknown' {
    const tick = priceToTicks(price, this.tickSize);
    if (this.lastTickIndex !== null) {
      if (tick > this.lastTickIndex) this.lastTickSide = 'buy';
      else if (tick < this.lastTickIndex) this.lastTickSide = 'sell';
    } else if (aggressor === 'buy' || aggressor === 'sell') {
      this.lastTickSide = aggressor;
    }
    this.lastTickIndex = tick;
    if (aggressor === 'buy' || aggressor === 'sell') {
      this.lastTickSide = aggressor;
      return aggressor;
    }
    return this.lastTickSide ?? 'unknown';
  }

  /** Record a non-snapshot trade print. Unknown aggressors fall back to the tick rule. */
  recordTrade(trade: Trade): void {
    if (!this.instrument || !trade || trade.isSnapshot) return;
    const price = finitePositive(trade.price);
    const size = finitePositive(trade.size);
    const timeMs = finitePositive(trade.eventTimeMs);
    if (price === null || size === null || timeMs === null) return;
    const normalizedPrice = normalizePriceValue(price);
    this.ensureOpen(timeMs);
    const cell = this.openTrades.get(normalizedPrice) ?? {
      price: normalizedPrice,
      buy: 0,
      sell: 0,
      unknown: 0,
      trades: 0,
    };
    const side = this.classify(normalizedPrice, trade.aggressor);
    const contracts = Math.floor(size);
    if (contracts <= 0) return;
    if (side === 'buy') cell.buy += contracts;
    else if (side === 'sell') cell.sell += contracts;
    else cell.unknown += contracts;
    cell.trades += 1;
    this.openTrades.set(normalizedPrice, cell);
    if (timeMs >= this.openLastTradeAtMs) {
      this.openLastTradePrice = normalizedPrice;
      this.openLastTradeAtMs = timeMs;
    }
  }

  /** Fold an MboBookEngine flow signal into the open bucket and refill-cycle tracker. */
  recordFlow(signal: MboFlowSignal): void {
    if (!this.instrument || !signal) return;
    if (signal.side !== 'buy' && signal.side !== 'sell') return;
    const price = finitePositive(signal.price);
    const timeMs = finitePositive(signal.timeMs);
    if (price === null || timeMs === null) return;
    const normalizedPrice = normalizePriceValue(price);
    this.ensureOpen(timeMs);
    const cell = this.openFlow.get(normalizedPrice) ?? {
      price: normalizedPrice,
      bidConsumed: 0,
      bidReplenished: 0,
      bidPulled: 0,
      bidCycles: 0,
      askConsumed: 0,
      askReplenished: 0,
      askPulled: 0,
      askCycles: 0,
    };
    const consumed = Math.max(0, Number(signal.consumedDelta) || 0);
    const added = Math.max(0, Number(signal.addedDelta) || 0);
    const pulledDelta = Number(signal.pulledDelta) || 0;
    const key = `${signal.side}:${normalizedPrice}`;
    let cycles = this.cycleStates.get(key);
    if (cycles && timeMs - cycles.lastConsumedAtMs > this.cycleWindowMs) {
      this.cycleStates.delete(key);
      cycles = undefined;
    }
    if (signal.side === 'buy') {
      cell.bidConsumed += consumed;
      cell.bidPulled += pulledDelta;
    } else {
      cell.askConsumed += consumed;
      cell.askPulled += pulledDelta;
    }
    if (consumed > 0) {
      if (!cycles) {
        cycles = { pendingConsumed: 0, lastConsumedAtMs: timeMs };
        this.cycleStates.set(key, cycles);
      }
      cycles.pendingConsumed += consumed;
      cycles.lastConsumedAtMs = Math.max(cycles.lastConsumedAtMs, timeMs);
    }
    if (added > 0 && cycles && cycles.pendingConsumed > 0) {
      const age = timeMs - cycles.lastConsumedAtMs;
      if (age <= this.cycleWindowMs && age >= -1000) {
        const replenished = Math.min(added, cycles.pendingConsumed);
        if (replenished > 0) {
          if (signal.side === 'buy') {
            cell.bidReplenished += replenished;
            cell.bidCycles += 1;
          } else {
            cell.askReplenished += replenished;
            cell.askCycles += 1;
          }
          cycles.pendingConsumed -= replenished;
        }
      }
    }
    if (cycles && cycles.pendingConsumed <= 0) this.cycleStates.delete(key);
    this.openFlow.set(normalizedPrice, cell);
  }

  /**
   * Finalize all completed buckets up to (but not including) the bucket that
   * contains `nowMs`. A missing/invalid liquidity sample starts a gap instead
   * of synthesizing zero-liquidity buckets.
   */
  advance(nowMs: number, liquidity: HeatmapLiquiditySample | null): HeatmapBucket[] {
    if (!this.instrument || !Number.isFinite(nowMs)) return [];
    const target = Math.floor(nowMs / this.bucketMs) * this.bucketMs;
    if (this.openTimeMs === null) {
      if (liquidity) this.openTimeMs = target;
      return [];
    }
    if (target <= this.openTimeMs) return [];
    if (!liquidity) {
      this.openTimeMs = null;
      this.openTrades.clear();
      this.openFlow.clear();
      this.cycleStates.clear();
      this.openLastTradePrice = null;
      this.openLastTradeAtMs = -Infinity;
      return [];
    }
    const maxCatchUp = Math.max(this.maxMemoryMs, 60_000);
    if (target - this.openTimeMs > maxCatchUp) {
      // Resumed after a long pause: treat the elapsed time as a gap.
      this.openTimeMs = target;
      this.openTrades.clear();
      this.openFlow.clear();
      this.cycleStates.clear();
      this.openLastTradePrice = null;
      this.openLastTradeAtMs = -Infinity;
      return [];
    }
    const finalized: HeatmapBucket[] = [];
    for (let timeMs = this.openTimeMs; timeMs < target; timeMs += this.bucketMs) {
      const bucket = this.buildBucket(timeMs, liquidity);
      this.buckets.set(timeMs, bucket);
      finalized.push(bucket);
    }
    this.openTimeMs = target;
    this.openTrades.clear();
    this.openFlow.clear();
    this.openLastTradePrice = null;
    this.openLastTradeAtMs = -Infinity;
    this.prune(target);
    return finalized;
  }

  private buildBucket(timeMs: number, liquidity: HeatmapLiquiditySample): HeatmapBucket {
    const levels: HeatmapLevel[] = [];
    const source: HeatmapSource = liquidity.source === 'mbo' ? 'mbo' : 'l2';
    for (const raw of Array.isArray(liquidity.levels) ? liquidity.levels : []) {
      const price = finitePositive(raw?.price);
      if (price === null) continue;
      const bid = Math.max(0, Math.floor(Number(raw.bid) || 0));
      const ask = Math.max(0, Math.floor(Number(raw.ask) || 0));
      if (bid <= 0 && ask <= 0) continue;
      levels.push({ price: normalizePriceValue(price), bid, ask });
    }
    levels.sort((a, b) => a.price - b.price);

    const trades: HeatmapTradeCell[] = [...this.openTrades.values()]
      .filter((cell) => cell.trades > 0)
      .map((cell) => ({ ...cell }))
      .sort((a, b) => a.price - b.price);

    const flow: HeatmapFlowCell[] = [];
    if (source === 'mbo') {
      for (const cell of this.openFlow.values()) {
        const normalized: HeatmapFlowCell = {
          price: cell.price,
          bidConsumed: Math.max(0, Math.floor(cell.bidConsumed)),
          bidReplenished: Math.max(0, Math.floor(cell.bidReplenished)),
          bidPulled: Math.max(0, Math.floor(cell.bidPulled)),
          bidCycles: Math.max(0, Math.floor(cell.bidCycles)),
          askConsumed: Math.max(0, Math.floor(cell.askConsumed)),
          askReplenished: Math.max(0, Math.floor(cell.askReplenished)),
          askPulled: Math.max(0, Math.floor(cell.askPulled)),
          askCycles: Math.max(0, Math.floor(cell.askCycles)),
        };
        if (
          normalized.bidConsumed > 0 ||
          normalized.bidReplenished > 0 ||
          normalized.bidPulled > 0 ||
          normalized.bidCycles > 0 ||
          normalized.askConsumed > 0 ||
          normalized.askReplenished > 0 ||
          normalized.askPulled > 0 ||
          normalized.askCycles > 0
        ) {
          flow.push(normalized);
        }
      }
      flow.sort((a, b) => a.price - b.price);
    }

    const bandLow = finitePositive(liquidity.bandLow);
    const bandHigh = finitePositive(liquidity.bandHigh);
    return {
      timeMs,
      durationMs: this.bucketMs,
      source,
      ...(bandLow !== null && bandHigh !== null && bandHigh >= bandLow ? { bandLow, bandHigh } : {}),
      ...(this.openLastTradePrice !== null ? { lastTradePrice: this.openLastTradePrice } : {}),
      levels,
      trades,
      flow,
    };
  }

  private prune(latestBucketMs: number): void {
    const cutoff = latestBucketMs - this.maxMemoryMs;
    for (const timeMs of this.buckets.keys()) {
      if (timeMs >= cutoff) break;
      this.buckets.delete(timeMs);
    }
  }
}

/**
 * Aggregate 250 ms heatmap buckets into wider columns for history backfill.
 * Levels use the last snapshot in each column; trades and MBO flow are summed.
 */
export function aggregateHeatmapBuckets(buckets: HeatmapBucket[], targetMs: number): HeatmapBucket[] {
  const width = Number.isFinite(Number(targetMs)) && Number(targetMs) > 0 ? Math.max(HEATMAP_BUCKET_MS, Math.floor(Number(targetMs))) : 1000;
  const sorted = [...buckets].sort((a, b) => a.timeMs - b.timeMs);
  if (sorted.length === 0) return [];
  if (width <= HEATMAP_BUCKET_MS) {
    return sorted.map((bucket) => ({
      ...cloneBucket(bucket),
      durationMs: Number.isFinite(bucket.durationMs) && bucket.durationMs > 0 ? bucket.durationMs : HEATMAP_BUCKET_MS,
    }));
  }
  const out: HeatmapBucket[] = [];
  let group: HeatmapBucket[] = [];
  let groupKey = NaN;
  let groupEnd = -Infinity;

  const flush = () => {
    if (group.length === 0) return;
    const first = group[0];
    const last = group[group.length - 1];
    const alignedStart = Math.floor(first.timeMs / width) * width;
    // Groups that begin mid-window (after a gap) keep their true start so a
    // backfill column never overlaps the preceding window.
    const startMs = Math.abs(first.timeMs - alignedStart) <= 1 ? alignedStart : first.timeMs;
    const tradeMap = new Map<number, HeatmapTradeCell>();
    const flowMap = new Map<number, HeatmapFlowCell>();
    let lastTradePrice: number | undefined;
    for (const bucket of group) {
      if (bucket.lastTradePrice !== undefined) lastTradePrice = bucket.lastTradePrice;
      for (const cell of bucket.trades) {
        const entry = tradeMap.get(cell.price) ?? {
          price: cell.price,
          buy: 0,
          sell: 0,
          unknown: 0,
          trades: 0,
        };
        entry.buy += cell.buy;
        entry.sell += cell.sell;
        entry.unknown += cell.unknown;
        entry.trades += cell.trades;
        tradeMap.set(cell.price, entry);
      }
      for (const cell of bucket.flow) {
        const entry = flowMap.get(cell.price) ?? {
          price: cell.price,
          bidConsumed: 0,
          bidReplenished: 0,
          bidPulled: 0,
          bidCycles: 0,
          askConsumed: 0,
          askReplenished: 0,
          askPulled: 0,
          askCycles: 0,
        };
        entry.bidConsumed += cell.bidConsumed;
        entry.bidReplenished += cell.bidReplenished;
        entry.bidPulled += cell.bidPulled;
        entry.bidCycles += cell.bidCycles;
        entry.askConsumed += cell.askConsumed;
        entry.askReplenished += cell.askReplenished;
        entry.askPulled += cell.askPulled;
        entry.askCycles += cell.askCycles;
        flowMap.set(cell.price, entry);
      }
    }
    const lastDuration =
      Number.isFinite(last.durationMs) && last.durationMs > 0 ? last.durationMs : HEATMAP_BUCKET_MS;
    out.push({
      timeMs: startMs,
      durationMs: Math.max(1, last.timeMs + lastDuration - startMs),
      source: last.source,
      ...(last.bandLow !== undefined ? { bandLow: last.bandLow } : {}),
      ...(last.bandHigh !== undefined ? { bandHigh: last.bandHigh } : {}),
      ...(lastTradePrice !== undefined ? { lastTradePrice } : {}),
      levels: last.levels.map((level) => ({ ...level })),
      trades: [...tradeMap.values()].sort((a, b) => a.price - b.price),
      flow: last.source === 'mbo' ? [...flowMap.values()].sort((a, b) => a.price - b.price) : [],
    });
    group = [];
  };

  for (const bucket of sorted) {
    const key = Math.floor(bucket.timeMs / width);
    const duration = Number.isFinite(bucket.durationMs) && bucket.durationMs > 0 ? bucket.durationMs : HEATMAP_BUCKET_MS;
    const contiguous = group.length > 0 && bucket.timeMs <= groupEnd + Math.max(1, HEATMAP_BUCKET_MS / 2);
    if (group.length > 0 && (key !== groupKey || !contiguous)) flush();
    if (group.length === 0) {
      groupKey = key;
      groupEnd = bucket.timeMs + duration;
    } else {
      groupEnd = Math.max(groupEnd, bucket.timeMs + duration);
    }
    group.push(bucket);
  }
  flush();
  return out;
}
