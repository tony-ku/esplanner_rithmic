import { decimalsForTickSize, priceToTicks, ticksToPrice } from './price.js';
import { getMarketSessionContext } from './valueArea.js';
import type {
  Aggressor,
  FootprintClassificationSource,
  FootprintPriceCell,
  FootprintTick,
  ProfileSessionKind,
  RotationFootprintBar,
  RotationMode,
} from './types.js';

export const DEFAULT_ROTATION_TICKS = 4;
export const MIN_ROTATION_TICKS = 1;
export const MAX_ROTATION_TICKS = 200;

export const DEFAULT_ROTATION_MODE: RotationMode = 'confirmed';
export const DEFAULT_RETRACE_PCT = 33;
export const MIN_RETRACE_PCT = 0;
export const MAX_RETRACE_PCT = 100;
export const MIN_MIN_LEG_TICKS = 1;
export const MAX_MIN_LEG_TICKS = 400;

export interface RotationFormation {
  rotationMode: RotationMode;
  minLegTicks: number;
  retracePct: number;
}

export interface RotationFormationInput {
  rotationMode?: unknown;
  minLegTicks?: unknown;
  retracePct?: unknown;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Resolve user/API formation settings into effective engine parameters.
 * Missing or invalid optional values fall back to the confirmed-swing defaults
 * (min leg = 2 x rotation ticks, 33% retrace confirmation).
 */
export function resolveRotationFormation(
  rotationTicks: number,
  raw?: RotationFormationInput | null,
): RotationFormation {
  const defaultLeg = Math.min(MAX_MIN_LEG_TICKS, Math.max(MIN_MIN_LEG_TICKS, rotationTicks * 2));
  const rawMin = Number(raw?.minLegTicks);
  const minLegCandidate =
    raw?.minLegTicks !== undefined && raw?.minLegTicks !== null && raw?.minLegTicks !== '' && Number.isFinite(rawMin) && rawMin > 0
      ? Math.floor(rawMin)
      : defaultLeg;
  const minLegTicks = Math.min(MAX_MIN_LEG_TICKS, Math.max(rotationTicks, minLegCandidate));
  const rawPct = Number(raw?.retracePct);
  const retracePct =
    raw?.retracePct !== undefined && raw?.retracePct !== null && raw?.retracePct !== '' && Number.isFinite(rawPct)
      ? clampInt(rawPct, MIN_RETRACE_PCT, MAX_RETRACE_PCT)
      : DEFAULT_RETRACE_PCT;
  const rotationMode: RotationMode = raw?.rotationMode === 'fast' ? 'fast' : DEFAULT_ROTATION_MODE;
  return { rotationMode, minLegTicks, retracePct };
}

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
  /** `confirmed` (default) pivot-anchored swing bars; `fast` legacy N-tick trigger split. */
  rotationMode?: RotationMode;
  /** Minimum leg extension from the last pivot before a reversal can confirm (default 2 x rotationTicks). */
  minLegTicks?: number;
  /** Minimum retracement as a percentage of the leg range (default 33; 0 disables). */
  retracePct?: number;
  source?: FootprintClassificationSource;
  /** Ticks before this timestamp warm the classifier but do not form bars. */
  recordFromMs?: number;
  maxBars?: number;
}

export interface RotationBarDelta {
  /** Bars that were created or modified (sorted by seq). */
  bars: RotationFootprintBar[];
  /** Seq numbers that no longer exist (failed pivots merged back into the preceding bar). */
  removedSeqs: number[];
}

interface BarSession {
  sessionKey: string;
  kind: ProfileSessionKind;
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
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

interface ConfirmedPrint extends VolumeSplit {
  timeMs: number;
  price: number;
  tickIndex: number;
  size: number;
}

interface ConfirmedInternalBar extends InternalBar {
  legBaseTick: number;
  extremeTick: number;
  extremeIndex: number;
  prints: ConfirmedPrint[];
  inProgress: boolean;
}

function cloneCell(cell: FootprintPriceCell): FootprintPriceCell {
  return { ...cell };
}

function addPrintStats(
  bar: InternalBar,
  tickIndex: number,
  price: number,
  size: number,
  timeMs: number,
  split: VolumeSplit,
): void {
  bar.volume += size;
  bar.trades += 1;
  bar.bidVolume += split.bidVolume;
  bar.askVolume += split.askVolume;
  bar.neutralVolume += split.neutralVolume;
  if (tickIndex > bar.highTick) bar.highTick = tickIndex;
  if (tickIndex < bar.lowTick) bar.lowTick = tickIndex;
  bar.closeTick = tickIndex;
  bar.endTimeMs = timeMs;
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
      price,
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

/**
 * Price-rotation footprint bars.
 *
 * `confirmed` mode (default): bars are swing legs between confirmed pivots.
 * A leg must first extend at least `minLegTicks` from its origin pivot (arm),
 * then a retracement of at least `max(rotationTicks, retracePct% of leg range)`
 * confirms the pivot. The bar is split at the exact pivot print, so the retrace
 * prints belong to the new opposite bar. The last leg is provisional: if price
 * takes out the pivot before the new leg arms, the failed pivot is merged back
 * into the preceding bar (the removed seq is reported in the delta).
 *
 * `fast` mode keeps the legacy behavior: a bar splits on any `rotationTicks`
 * move against the running extreme and the trigger print starts the new bar.
 *
 * A bar never splits on time; bars reset at RTH/evening session boundaries.
 */
export class RotationBarEngine {
  private readonly tickSize: number;
  private readonly precision: number;
  private readonly rotationTicks: number;
  private readonly rotationMode: RotationMode;
  private readonly minLegTicks: number;
  private readonly retracePct: number;
  private readonly source: FootprintClassificationSource;
  private readonly recordFromMs: number;
  private readonly maxBars: number;
  private readonly classifier: RotationClassifier;
  // Fast mode state.
  private finalized: RotationFootprintBar[] = [];
  private active: InternalBar | null = null;
  // Confirmed mode state.
  private confirmedFinalized: ConfirmedInternalBar[] = [];
  private confirmedActive: ConfirmedInternalBar | null = null;
  private nextSeq = 1;

  constructor(options: RotationBarEngineOptions) {
    if (!Number.isFinite(options.tickSize) || options.tickSize <= 0) {
      throw new Error(`RotationBarEngine requires a positive tick size (received ${options.tickSize})`);
    }
    const rotationTicks = options.rotationTicks ?? DEFAULT_ROTATION_TICKS;
    if (!Number.isInteger(rotationTicks) || rotationTicks < MIN_ROTATION_TICKS || rotationTicks > MAX_ROTATION_TICKS) {
      throw new Error(`rotationTicks must be an integer between ${MIN_ROTATION_TICKS} and ${MAX_ROTATION_TICKS}`);
    }
    const rotationMode = options.rotationMode ?? DEFAULT_ROTATION_MODE;
    if (rotationMode !== 'confirmed' && rotationMode !== 'fast') {
      throw new Error('rotationMode must be confirmed or fast');
    }
    const rawMinLeg = options.minLegTicks ?? Math.min(MAX_MIN_LEG_TICKS, rotationTicks * 2);
    if (!Number.isInteger(rawMinLeg) || rawMinLeg < MIN_MIN_LEG_TICKS || rawMinLeg > MAX_MIN_LEG_TICKS) {
      throw new Error(`minLegTicks must be an integer between ${MIN_MIN_LEG_TICKS} and ${MAX_MIN_LEG_TICKS}`);
    }
    const minLegTicks = Math.max(rotationTicks, rawMinLeg);
    const retracePct = options.retracePct ?? DEFAULT_RETRACE_PCT;
    if (!Number.isInteger(retracePct) || retracePct < MIN_RETRACE_PCT || retracePct > MAX_RETRACE_PCT) {
      throw new Error(`retracePct must be an integer between ${MIN_RETRACE_PCT} and ${MAX_RETRACE_PCT}`);
    }
    this.tickSize = options.tickSize;
    this.precision = decimalsForTickSize(options.tickSize);
    this.rotationTicks = rotationTicks;
    this.rotationMode = rotationMode;
    this.minLegTicks = minLegTicks;
    this.retracePct = retracePct;
    this.source = options.source ?? 'rotation';
    this.recordFromMs = options.recordFromMs ?? Number.NEGATIVE_INFINITY;
    this.maxBars = Math.max(10, options.maxBars ?? 20000);
    this.classifier = new RotationClassifier(options.tickSize);
  }

  getRotationTicks(): number {
    return this.rotationTicks;
  }

  getRotationMode(): RotationMode {
    return this.rotationMode;
  }

  getMinLegTicks(): number {
    return this.minLegTicks;
  }

  getRetracePct(): number {
    return this.retracePct;
  }

  getSource(): FootprintClassificationSource {
    return this.source;
  }

  /**
   * Process one print. Returns the bars that changed (plus any removed seqs
   * for merged failed pivots), or null when the print did not affect any
   * recorded bar.
   */
  applyTick(tick: FootprintTick): RotationBarDelta | null {
    if (!Number.isFinite(tick.timeMs) || tick.timeMs <= 0) return null;
    if (!Number.isFinite(tick.price) || tick.price <= 0) return null;
    if (!Number.isFinite(tick.size) || tick.size <= 0) return null;

    const split = this.classifyPrint(tick);
    if (tick.timeMs < this.recordFromMs) return null;

    const context = getMarketSessionContext(tick.timeMs);
    const session = context.active;
    if (!session) return null;

    const tickIndex = priceToTicks(tick.price, this.tickSize);
    if (this.rotationMode === 'confirmed') {
      return this.applyConfirmedTick(tick, session, tickIndex, split);
    }
    return this.applyFastTick(tick, session, tickIndex, split);
  }

  /** Return a copy of all bars (finalized then the current in-progress bar). */
  getBars(): RotationFootprintBar[] {
    if (this.rotationMode === 'confirmed') {
      const bars = this.confirmedFinalized.map((bar) => this.snapshotConfirmed(bar));
      if (this.confirmedActive) bars.push(this.snapshotConfirmed(this.confirmedActive));
      return bars;
    }
    const bars = this.finalized.map((bar) => ({ ...bar, cells: bar.cells.map(cloneCell) }));
    if (this.active) bars.push(this.snapshot(this.active));
    return bars;
  }

  // ---------------------------------------------------------------------------
  // Fast (legacy) rotation mode
  // ---------------------------------------------------------------------------

  private applyFastTick(
    tick: FootprintTick,
    session: BarSession,
    tickIndex: number,
    split: VolumeSplit,
  ): RotationBarDelta | null {
    if (!this.active) {
      const bar = this.createBar(session, tick, tickIndex, 'undecided', split);
      this.active = bar;
      return { bars: [this.snapshot(bar)], removedSeqs: [] };
    }

    const bar = this.active;
    if (bar.sessionKey !== session.sessionKey) {
      const previous = this.finalizeActive();
      const next = this.createBar(session, tick, tickIndex, 'undecided', split);
      this.active = next;
      const changed: RotationFootprintBar[] = [];
      if (previous) changed.push(previous);
      changed.push(this.snapshot(next));
      return { bars: changed, removedSeqs: [] };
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
      return { bars: changed, removedSeqs: [] };
    }

    if (tickIndex > bar.highTick) bar.highTick = tickIndex;
    if (tickIndex < bar.lowTick) bar.lowTick = tickIndex;
    bar.closeTick = tickIndex;
    bar.endTimeMs = tick.timeMs;
    this.addPrintToBar(bar, tick, tickIndex, split);
    return { bars: [this.snapshot(bar)], removedSeqs: [] };
  }

  private createBar(
    session: BarSession,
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
      rotationMode: this.rotationMode,
      minLegTicks: this.minLegTicks,
      retracePct: this.retracePct,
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

  // ---------------------------------------------------------------------------
  // Confirmed pivot-anchored swing mode
  // ---------------------------------------------------------------------------

  private applyConfirmedTick(
    tick: FootprintTick,
    session: BarSession,
    tickIndex: number,
    split: VolumeSplit,
  ): RotationBarDelta | null {
    const print: ConfirmedPrint = {
      timeMs: tick.timeMs,
      price: tick.price,
      tickIndex,
      size: Math.floor(tick.size),
      bidVolume: split.bidVolume,
      askVolume: split.askVolume,
      neutralVolume: split.neutralVolume,
    };

    if (!this.confirmedActive) {
      const bar = this.createConfirmedBar(this.nextSeq++, session, [print], 'undecided', tickIndex, true);
      this.confirmedActive = bar;
      return { bars: [this.snapshotConfirmed(bar)], removedSeqs: [] };
    }

    const active = this.confirmedActive;
    if (active.sessionKey !== session.sessionKey) {
      active.inProgress = false;
      this.pushConfirmedFinalized(active);
      const next = this.createConfirmedBar(this.nextSeq++, session, [print], 'undecided', tickIndex, true);
      this.confirmedActive = next;
      return {
        bars: [this.snapshotConfirmed(active), this.snapshotConfirmed(next)],
        removedSeqs: [],
      };
    }

    this.appendConfirmedPrint(active, print);
    if (active.direction === 'undecided') {
      return { bars: [this.snapshotConfirmed(active)], removedSeqs: [] };
    }

    const direction = active.direction;
    const rangeTicks =
      direction === 'up' ? active.extremeTick - active.legBaseTick : active.legBaseTick - active.extremeTick;
    const armed = rangeTicks >= this.minLegTicks;
    const retraceTicks =
      direction === 'up' ? active.extremeTick - tickIndex : tickIndex - active.extremeTick;
    const threshold = Math.max(
      this.rotationTicks,
      Math.ceil((rangeTicks * this.retracePct) / 100),
    );
    if (
      armed &&
      retraceTicks > 0 &&
      retraceTicks >= threshold &&
      active.extremeIndex < active.prints.length - 1
    ) {
      return this.confirmConfirmedSplit(active, session);
    }

    if (!armed) {
      const crossedBase =
        direction === 'up' ? tickIndex < active.legBaseTick : tickIndex > active.legBaseTick;
      if (crossedBase) return this.invalidateConfirmedLeg(active, session);
    }

    return { bars: [this.snapshotConfirmed(active)], removedSeqs: [] };
  }

  private createConfirmedBar(
    seq: number,
    session: BarSession,
    prints: ConfirmedPrint[],
    direction: 'up' | 'down' | 'undecided',
    legBaseTick: number,
    inProgress: boolean,
  ): ConfirmedInternalBar {
    const first = prints[0];
    const bar: ConfirmedInternalBar = {
      seq,
      sessionKey: session.sessionKey,
      sessionKind: session.kind,
      sessionDate: session.sessionDate,
      sessionStartMs: session.sessionStartMs,
      sessionEndMs: session.sessionEndMs,
      direction,
      startTimeMs: first.timeMs,
      endTimeMs: first.timeMs,
      openTick: first.tickIndex,
      highTick: first.tickIndex,
      lowTick: first.tickIndex,
      closeTick: first.tickIndex,
      volume: 0,
      trades: 0,
      bidVolume: 0,
      askVolume: 0,
      neutralVolume: 0,
      cells: new Map(),
      legBaseTick,
      extremeTick: first.tickIndex,
      extremeIndex: 0,
      prints: [],
      inProgress,
    };
    for (const print of prints) {
      this.appendConfirmedPrint(bar, print);
    }
    return bar;
  }

  private appendConfirmedPrint(bar: ConfirmedInternalBar, print: ConfirmedPrint): void {
    const index = bar.prints.length;
    bar.prints.push(print);
    addPrintStats(bar, print.tickIndex, print.price, print.size, print.timeMs, print);
    if (bar.direction === 'undecided') {
      if (print.tickIndex > bar.openTick) {
        bar.direction = 'up';
        bar.extremeTick = print.tickIndex;
        bar.extremeIndex = index;
      } else if (print.tickIndex < bar.openTick) {
        bar.direction = 'down';
        bar.extremeTick = print.tickIndex;
        bar.extremeIndex = index;
      }
    } else if (bar.direction === 'up') {
      if (print.tickIndex >= bar.extremeTick) {
        bar.extremeTick = print.tickIndex;
        bar.extremeIndex = index;
      }
    } else if (print.tickIndex <= bar.extremeTick) {
      bar.extremeTick = print.tickIndex;
      bar.extremeIndex = index;
    }
  }

  private recomputeConfirmedExtreme(bar: ConfirmedInternalBar): void {
    if (bar.direction === 'undecided' || bar.prints.length === 0) {
      bar.extremeTick = bar.openTick;
      bar.extremeIndex = 0;
      return;
    }
    let extreme = bar.direction === 'up' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    let index = 0;
    for (let i = 0; i < bar.prints.length; i += 1) {
      const tick = bar.prints[i].tickIndex;
      if (bar.direction === 'up' ? tick >= extreme : tick <= extreme) {
        extreme = tick;
        index = i;
      }
    }
    bar.extremeTick = extreme;
    bar.extremeIndex = index;
  }

  private pushConfirmedFinalized(bar: ConfirmedInternalBar): void {
    const previousLast = this.confirmedFinalized[this.confirmedFinalized.length - 1];
    if (previousLast) previousLast.prints = [];
    this.confirmedFinalized.push(bar);
    if (this.confirmedFinalized.length > this.maxBars) {
      this.confirmedFinalized.splice(0, this.confirmedFinalized.length - this.maxBars);
    }
  }

  private confirmConfirmedSplit(active: ConfirmedInternalBar, session: BarSession): RotationBarDelta {
    const oldDirection = active.direction === 'up' ? 'up' : 'down';
    const pivotIndex = active.extremeIndex;
    const pivotTick = active.extremeTick;
    const prefix = active.prints.slice(0, pivotIndex + 1);
    const suffix = active.prints.slice(pivotIndex + 1);
    const pivotBar = this.createConfirmedBar(
      active.seq,
      session,
      prefix,
      oldDirection,
      active.legBaseTick,
      false,
    );
    this.pushConfirmedFinalized(pivotBar);
    const newDirection = oldDirection === 'up' ? 'down' : 'up';
    const newActive = this.createConfirmedBar(
      this.nextSeq++,
      session,
      suffix,
      newDirection,
      pivotTick,
      true,
    );
    this.confirmedActive = newActive;
    return {
      bars: [this.snapshotConfirmed(pivotBar), this.snapshotConfirmed(newActive)],
      removedSeqs: [],
    };
  }

  private invalidateConfirmedLeg(active: ConfirmedInternalBar, session: BarSession): RotationBarDelta {
    const last = this.confirmedFinalized[this.confirmedFinalized.length - 1];
    if (last && last.sessionKey === active.sessionKey) {
      this.confirmedFinalized.pop();
      const combined = last.prints.concat(active.prints);
      const merged = this.createConfirmedBar(
        last.seq,
        session,
        combined,
        last.direction,
        last.legBaseTick,
        true,
      );
      this.confirmedActive = merged;
      return { bars: [this.snapshotConfirmed(merged)], removedSeqs: [active.seq] };
    }
    // First leg of the session: flip the candidate direction around the open.
    active.direction = active.direction === 'up' ? 'down' : 'up';
    active.legBaseTick = active.openTick;
    this.recomputeConfirmedExtreme(active);
    return { bars: [this.snapshotConfirmed(active)], removedSeqs: [] };
  }

  private snapshotConfirmed(bar: ConfirmedInternalBar): RotationFootprintBar {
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
      rotationMode: this.rotationMode,
      minLegTicks: this.minLegTicks,
      retracePct: this.retracePct,
      source: this.source,
      inProgress: bar.inProgress,
    };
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
}
