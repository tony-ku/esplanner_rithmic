import type { Aggressor, Bar } from './types.js';

export interface TradeBarInput {
  price: number;
  size: number;
  aggressor: Aggressor;
  eventTimeMs: number;
}

export interface TradeBarResult {
  bar: Bar;
  isNew: boolean;
  corrected: boolean;
}

function cloneBar(bar: Bar): Bar {
  return { ...bar };
}

function validateOfficialBar(bar: Bar): Bar {
  if (!Number.isFinite(bar.time) || bar.time < 0) throw new Error(`Invalid bar time: ${bar.time}`);
  for (const field of ['open', 'high', 'low', 'close'] as const) {
    if (!Number.isFinite(bar[field]) || bar[field] <= 0) {
      throw new Error(`Invalid bar ${field}: ${String(bar[field])}`);
    }
  }
  for (const field of ['volume', 'trades', 'buyVolume', 'sellVolume'] as const) {
    if (!Number.isFinite(bar[field]) || bar[field] < 0) {
      throw new Error(`Invalid bar ${field}: ${String(bar[field])}`);
    }
  }
  return { ...bar };
}

export class BarEngine {
  private readonly bars = new Map<number, Bar>();
  private readonly periodSec: number;
  private readonly maxBars: number;

  constructor(periodSec: number, maxBars = 20000) {
    if (!Number.isInteger(periodSec) || periodSec <= 0) throw new Error(`Invalid bar period: ${periodSec}`);
    if (!Number.isInteger(maxBars) || maxBars < 1) throw new Error(`Invalid max bars: ${maxBars}`);
    this.periodSec = periodSec;
    this.maxBars = maxBars;
  }

  getPeriodSec(): number {
    return this.periodSec;
  }

  bucketTime(eventTimeMs: number): number {
    return Math.floor(eventTimeMs / (this.periodSec * 1000)) * this.periodSec;
  }

  getBar(time: number): Bar | undefined {
    const bar = this.bars.get(time);
    return bar ? cloneBar(bar) : undefined;
  }

  getBars(): Bar[] {
    return [...this.bars.keys()].sort((a, b) => a - b).map((time) => cloneBar(this.bars.get(time) as Bar));
  }

  size(): number {
    return this.bars.size;
  }

  clear(): void {
    this.bars.clear();
  }

  applyTrade(input: TradeBarInput): TradeBarResult | null {
    if (!Number.isFinite(input.eventTimeMs) || input.eventTimeMs <= 0) return null;
    if (!Number.isFinite(input.price) || input.price <= 0) return null;
    if (!Number.isFinite(input.size) || input.size <= 0) return null;

    const time = this.bucketTime(input.eventTimeMs);
    if (time <= 0) return null;

    const existing = this.bars.get(time);
    const newestTime = this.newestTime();

    // Official closed bars always win; late trades never add volume on top of them.
    if (existing && existing.status === 'official') return null;

    if (existing) {
      existing.high = Math.max(existing.high, input.price);
      existing.low = Math.min(existing.low, input.price);
      existing.close = input.price;
      existing.volume += input.size;
      existing.trades += 1;
      if (input.aggressor === 'buy') existing.buyVolume += input.size;
      else if (input.aggressor === 'sell') existing.sellVolume += input.size;
      const corrected = newestTime !== undefined && time < newestTime;
      return { bar: cloneBar(existing), isNew: false, corrected };
    }

    // If the engine is already full, an out-of-retention late trade is ignored.
    if (this.bars.size >= this.maxBars && newestTime !== undefined) {
      const oldest = this.oldestTime();
      if (oldest !== undefined && time < oldest) return null;
    }

    const bar: Bar = {
      time,
      open: input.price,
      high: input.price,
      low: input.price,
      close: input.price,
      volume: input.size,
      trades: 1,
      buyVolume: input.aggressor === 'buy' ? input.size : 0,
      sellVolume: input.aggressor === 'sell' ? input.size : 0,
      status: 'live',
      source: 'ticks',
    };
    this.bars.set(time, bar);
    this.prune();
    return { bar: cloneBar(bar), isNew: true, corrected: false };
  }

  applyOfficialBar(bar: Bar): Bar | null {
    const normalized = validateOfficialBar(bar);
    if (normalized.time % this.periodSec !== 0) {
      throw new Error(`Official bar time ${normalized.time} is not aligned to period ${this.periodSec}`);
    }
    this.bars.set(normalized.time, normalized);
    this.prune();
    const retained = this.bars.get(normalized.time);
    return retained ? cloneBar(retained) : null;
  }

  loadHistory(bars: Bar[]): Bar[] {
    const ordered = [...bars].sort((a, b) => a.time - b.time);
    for (const bar of ordered) {
      this.applyOfficialBar({ ...bar, status: 'official' });
    }
    // Return only bars that actually survived retention, in ascending order.
    return this.getBars();
  }

  private prune(): void {
    if (this.bars.size <= this.maxBars) return;
    const keys = [...this.bars.keys()].sort((a, b) => a - b);
    const excess = this.bars.size - this.maxBars;
    for (let i = 0; i < excess; i += 1) this.bars.delete(keys[i]);
  }

  private newestTime(): number | undefined {
    let newest: number | undefined;
    for (const time of this.bars.keys()) {
      if (newest === undefined || time > newest) newest = time;
    }
    return newest;
  }

  private oldestTime(): number | undefined {
    let oldest: number | undefined;
    for (const time of this.bars.keys()) {
      if (oldest === undefined || time < oldest) oldest = time;
    }
    return oldest;
  }
}
