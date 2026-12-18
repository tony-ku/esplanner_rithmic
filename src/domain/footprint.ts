import { decimalsForTickSize, priceToTicks, ticksToPrice } from './price.js';
import { getMarketSessionContext } from './valueArea.js';
import type {
  Aggressor,
  FootprintClassificationSource,
  FootprintPriceCell,
  FootprintTick,
  ProfileSessionKind,
  RotationFootprintBar,
} from './types.js';

export const DEFAULT_ROTATION_TICKS = 4;
export const MIN_ROTATION_TICKS = 1;
export const MAX_ROTATION_TICKS = 200;

export interface VolumeSplit {
  bidVolume: number;
  askVolume: number;
  neutralVolume: number;
}

/**
 * Normalize Rithmic's per-print bid/ask split so the three components always
 * add up to the trade size. If both sides are missing the whole print is
 * neutral; if the reported split is inconsistent it is clamped rather than
 * silently inflating volume.
 */
export function normalizeRithmicSplit(size: number, bidRaw: number, askRaw: number): VolumeSplit {
  const total = Number.isFinite(size) && size > 0 ? Math.floor(size) : 0;
  if (total <= 0) return { bidVolume: 0, askVolume: 0, neutralVolume: 0 };
  const bid = Number.isFinite(bidRaw) && bidRaw > 0 ? Math.floor(bidRaw) : 0;
  const ask = Number.isFinite(askRaw) && askRaw > 0 ? Math.floor(askRaw) : 0;
  const split = bid + ask;
  if (split <= 0) return { bidVolume: 0, askVolume: 0, neutralVolume: total };
  if (split === total) return { bidVolume: bid, askVolume: ask, neutralVolume: 0 };
  if (split < total) return { bidVolume: bid, askVolume: ask, neutralVolume: total - split };
  // Inconsistent over-report: scale proportionally while preserving the total.
  const bidScaled = Math.floor((total * bid) / split);
  const askScaled = total - bidScaled;
  return { bidVolume: bidScaled, askVolume: askScaled, neutralVolume: 0 };
}

/**
 * Tick-rule / rotation classifier over chronological prints. Equal-price
 * prints inherit the last non-zero direction; state is continuous across
 * bars and sessions.
 */
export class RotationClassifier {
  private lastTick: number | null = null;
  private lastSide: 'bid' | 'ask' | null = null;

  constructor(private readonly tickSize: number) {}

  reset(): void {
    this.lastTick = null;
    this.lastSide = null;
  }

  getLastTick(): number | null {
    return this.lastTick;
  }

  getLastSide(): 'bid' | 'ask' | null {
    return this.lastSide;
  }

  /**
   * Classify one print. The optional aggressor is only used when no prior
   * direction has ever been established (first print after reset).
   */
  classify(price: number, fallbackAggressor?: Aggressor): 'bid' | 'ask' | null {
    if (!Number.isFinite(price) || price <= 0) return null;
    const tick = priceToTicks(price, this.tickSize);
    if (this.lastTick !== null) {
      if (tick > this.lastTick) this.lastSide = 'ask';
      else if (tick < this.lastTick) this.lastSide = 'bid';
    }
    this.lastTick = tick;
    if (this.lastSide === null) {
      if (fallbackAggressor === 'buy') this.lastSide = 'ask';
      else if (fallbackAggressor === 'sell') this.lastSide = 'bid';
    }
    return this.lastSide;
  }
}

export interface RotationBarEngineOptions {
  tickSize: number;
  rotationTicks?: number;
  source?: FootprintClassificationSource;
  /** Ticks before this timestamp warm the classifier but do not form bars. */
  recordFromMs?: number;
  maxBars?: number;
}

interface InternalBar {
  seq: number;
  sessionKey: string;
  sessionKind: ProfileSessionKind;
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
  direction: 'up' | 'down' | 'undecided';
  startTimeMs: number;
  endTimeMs: number;
  openTick: number;
  highTick: number;
  lowTick: number;
  closeTick: number;
  volume: number;
  trades: number;
  bidVolume: number;
  askVolume: number;
  neutralVolume: number;
  cells: Map<number, FootprintPriceCell>;
}

function cloneCell(cell: FootprintPriceCell): FootprintPriceCell {
  return { ...cell };
}

/**
 * Price-rotation footprint bars.
 *
 * A bar never splits on time. While direction is `up` a new bar starts only
 * when a print is at least `rotationTicks` below the running high; while
 * `down` when a print is at least `rotationTicks` above the running low. The
 * triggering print belongs to the new bar. Bars reset at RTH/evening session
 * boundaries.
 */
export class RotationBarEngine {
  private readonly tickSize: number;
  private readonly precision: number;
  private readonly rotationTicks: number;
  private readonly source: FootprintClassificationSource;
  private readonly recordFromMs: number;
  private readonly maxBars: number;
  private readonly classifier: RotationClassifier;
  private finalized: RotationFootprintBar[] = [];
  private active: InternalBar | null = null;
  private nextSeq = 1;

  constructor(options: RotationBarEngineOptions) {
    if (!Number.isFinite(options.tickSize) || options.tickSize <= 0) {
      throw new Error(`RotationBarEngine requires a positive tick size (received ${options.tickSize})`);
    }
    const rotationTicks = options.rotationTicks ?? DEFAULT_ROTATION_TICKS;
    if (!Number.isInteger(rotationTicks) || rotationTicks < MIN_ROTATION_TICKS || rotationTicks > MAX_ROTATION_TICKS) {
      throw new Error(`rotationTicks must be an integer between ${MIN_ROTATION_TICKS} and ${MAX_ROTATION_TICKS}`);
    }
    this.tickSize = options.tickSize;
    this.precision = decimalsForTickSize(options.tickSize);
    this.rotationTicks = rotationTicks;
    this.source = options.source ?? 'rotation';
    this.recordFromMs = options.recordFromMs ?? Number.NEGATIVE_INFINITY;
    this.maxBars = Math.max(10, options.maxBars ?? 20000);
    this.classifier = new RotationClassifier(options.tickSize);
  }

  getRotationTicks(): number {
    return this.rotationTicks;
  }

  getSource(): FootprintClassificationSource {
    return this.source;
  }

  /**
   * Process one print. Returns the bars that changed (the finalized previous
   * bar and/or the new/updated active bar), or null when the print did not
   * affect any recorded bar.
   */
  applyTick(tick: FootprintTick): RotationFootprintBar[] | null {
    if (!Number.isFinite(tick.timeMs) || tick.timeMs <= 0) return null;
    if (!Number.isFinite(tick.price) || tick.price <= 0) return null;
    if (!Number.isFinite(tick.size) || tick.size <= 0) return null;

    const split = this.classifyPrint(tick);
    if (tick.timeMs < this.recordFromMs) return null;

    const context = getMarketSessionContext(tick.timeMs);
    const session = context.active;
    if (!session) return null;

    const tickIndex = priceToTicks(tick.price, this.tickSize);
    if (!this.active) {
      const bar = this.createBar(session, tick, tickIndex, 'undecided', split);
      this.active = bar;
      return [this.snapshot(bar)];
    }

    const bar = this.active;
    if (bar.sessionKey !== session.sessionKey) {
      const previous = this.finalizeActive();
      const next = this.createBar(session, tick, tickIndex, 'undecided', split);
      this.active = next;
      const changed: RotationFootprintBar[] = [];
      if (previous) changed.push(previous);
      changed.push(this.snapshot(next));
      return changed;
    }

    let reversalDirection: 'up' | 'down' | null = null;
    if (bar.direction === 'undecided') {
      if (tickIndex > bar.openTick) bar.direction = 'up';
      else if (tickIndex < bar.openTick) bar.direction = 'down';
    } else if (bar.direction === 'up') {
      if (tickIndex > bar.highTick) {
        bar.highTick = tickIndex;
      } else if (bar.highTick - tickIndex >= this.rotationTicks) {
        reversalDirection = 'down';
      }
    } else {
      if (tickIndex < bar.lowTick) {
        bar.lowTick = tickIndex;
      } else if (tickIndex - bar.lowTick >= this.rotationTicks) {
        reversalDirection = 'up';
      }
    }

    if (reversalDirection) {
      const previous = this.finalizeActive();
      const next = this.createBar(session, tick, tickIndex, reversalDirection, split);
      this.active = next;
      const changed: RotationFootprintBar[] = [];
      if (previous) changed.push(previous);
      changed.push(this.snapshot(next));
      return changed;
    }

    if (tickIndex > bar.highTick) bar.highTick = tickIndex;
    if (tickIndex < bar.lowTick) bar.lowTick = tickIndex;
    bar.closeTick = tickIndex;
    bar.endTimeMs = tick.timeMs;
    this.addPrintToBar(bar, tick, tickIndex, split);
    return [this.snapshot(bar)];
  }

  /** Return a copy of all bars (finalized then the current in-progress bar). */
  getBars(): RotationFootprintBar[] {
    const bars = this.finalized.map((bar) => ({ ...bar, cells: bar.cells.map(cloneCell) }));
    if (this.active) bars.push(this.snapshot(this.active));
    return bars;
  }

  private classifyPrint(tick: FootprintTick): VolumeSplit {
    const size = Math.floor(tick.size);
    if (this.source === 'rithmic') {
      if (tick.bidVolume > 0 || tick.askVolume > 0) {
        return normalizeRithmicSplit(size, tick.bidVolume, tick.askVolume);
      }
      if (tick.aggressor === 'buy') return { bidVolume: 0, askVolume: size, neutralVolume: 0 };
      if (tick.aggressor === 'sell') return { bidVolume: size, askVolume: 0, neutralVolume: 0 };
      return { bidVolume: 0, askVolume: 0, neutralVolume: size };
    }
    const side = this.classifier.classify(tick.price, tick.aggressor);
    if (side === 'ask') return { bidVolume: 0, askVolume: size, neutralVolume: 0 };
    if (side === 'bid') return { bidVolume: size, askVolume: 0, neutralVolume: 0 };
    return { bidVolume: 0, askVolume: 0, neutralVolume: size };
  }

  private createBar(
    session: { sessionKey: string; kind: ProfileSessionKind; sessionDate: string; sessionStartMs: number; sessionEndMs: number },
    tick: FootprintTick,
    tickIndex: number,
    direction: 'up' | 'down' | 'undecided',
    split: VolumeSplit,
  ): InternalBar {
    const size = Math.floor(tick.size);
    const bar: InternalBar = {
      seq: this.nextSeq++,
      sessionKey: session.sessionKey,
      sessionKind: session.kind,
      sessionDate: session.sessionDate,
      sessionStartMs: session.sessionStartMs,
      sessionEndMs: session.sessionEndMs,
      direction,
      startTimeMs: tick.timeMs,
      endTimeMs: tick.timeMs,
      openTick: tickIndex,
      highTick: tickIndex,
      lowTick: tickIndex,
      closeTick: tickIndex,
      volume: size,
      trades: 1,
      bidVolume: split.bidVolume,
      askVolume: split.askVolume,
      neutralVolume: split.neutralVolume,
      cells: new Map(),
    };
    bar.cells.set(tickIndex, {
      price: ticksToPrice(tickIndex, this.tickSize, this.precision),
      bidVolume: split.bidVolume,
      askVolume: split.askVolume,
      neutralVolume: split.neutralVolume,
      bidTrades: split.bidVolume > 0 ? 1 : 0,
      askTrades: split.askVolume > 0 ? 1 : 0,
      neutralTrades: split.neutralVolume > 0 ? 1 : 0,
      trades: 1,
    });
    return bar;
  }

  private addPrintToBar(bar: InternalBar, tick: FootprintTick, tickIndex: number, split: VolumeSplit): void {
    const size = Math.floor(tick.size);
    bar.volume += size;
    bar.trades += 1;
    bar.bidVolume += split.bidVolume;
    bar.askVolume += split.askVolume;
    bar.neutralVolume += split.neutralVolume;
    const existing = bar.cells.get(tickIndex);
    if (existing) {
      existing.bidVolume += split.bidVolume;
      existing.askVolume += split.askVolume;
      existing.neutralVolume += split.neutralVolume;
      existing.bidTrades = (existing.bidTrades ?? 0) + (split.bidVolume > 0 ? 1 : 0);
      existing.askTrades = (existing.askTrades ?? 0) + (split.askVolume > 0 ? 1 : 0);
      existing.neutralTrades = (existing.neutralTrades ?? 0) + (split.neutralVolume > 0 ? 1 : 0);
      existing.trades = (existing.trades ?? 0) + 1;
    } else {
      bar.cells.set(tickIndex, {
        price: ticksToPrice(tickIndex, this.tickSize, this.precision),
        bidVolume: split.bidVolume,
        askVolume: split.askVolume,
        neutralVolume: split.neutralVolume,
        bidTrades: split.bidVolume > 0 ? 1 : 0,
        askTrades: split.askVolume > 0 ? 1 : 0,
        neutralTrades: split.neutralVolume > 0 ? 1 : 0,
        trades: 1,
      });
    }
  }

  private snapshot(bar: InternalBar): RotationFootprintBar {
    const cells = [...bar.cells.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, cell]) => cloneCell(cell));
    return {
      seq: bar.seq,
      sessionKey: bar.sessionKey,
      sessionKind: bar.sessionKind,
      sessionDate: bar.sessionDate,
      sessionStartMs: bar.sessionStartMs,
      sessionEndMs: bar.sessionEndMs,
      direction: bar.direction,
      startTimeMs: bar.startTimeMs,
      endTimeMs: bar.endTimeMs,
      open: ticksToPrice(bar.openTick, this.tickSize, this.precision),
      high: ticksToPrice(bar.highTick, this.tickSize, this.precision),
      low: ticksToPrice(bar.lowTick, this.tickSize, this.precision),
      close: ticksToPrice(bar.closeTick, this.tickSize, this.precision),
      volume: bar.volume,
      trades: bar.trades,
      bidVolume: bar.bidVolume,
      askVolume: bar.askVolume,
      neutralVolume: bar.neutralVolume,
      cells,
      rotationTicks: this.rotationTicks,
      source: this.source,
      inProgress: true,
    };
  }

  private finalizeActive(): RotationFootprintBar | null {
    if (!this.active) return null;
    const snapshot = this.snapshot(this.active);
    snapshot.inProgress = false;
    this.finalized.push(snapshot);
    this.active = null;
    if (this.finalized.length > this.maxBars) {
      this.finalized.splice(0, this.finalized.length - this.maxBars);
    }
    return { ...snapshot, cells: snapshot.cells.map(cloneCell) };
  }
}
