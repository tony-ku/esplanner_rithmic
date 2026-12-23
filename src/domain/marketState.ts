import { BarEngine } from './barEngine.js';
import {
  HEATMAP_RECORD_DEPTH_TICKS,
  HeatmapEngine,
  type HeatmapBucket,
  type HeatmapLevel,
  type HeatmapLiquiditySample,
  type HeatmapMemoryCoverage,
} from './heatmap.js';
import { MboBookEngine, type MboViewOptions } from './mboBook.js';
import { VolumeProfileEngine, type SessionWindow } from './valueArea.js';
import type {
  Bar,
  BookSnapshot,
  FootprintMinute,
  Instrument,
  MboOrderEvent,
  MboSnapshot,
  MboSnapshotFrame,
  MboStatus,
  MarketSnapshot,
  PreviousValueAreaSnapshot,
  ProviderKind,
  ProviderStatus,
  PublicState,
  Quote,
  Trade,
  ValueAreaBucket,
  ValueAreaLevel,
  ValueAreaSnapshot,
  ValueAreaSource,
} from './types.js';

export interface MarketStateOptions {
  provider: ProviderKind;
  periodSec: number;
  maxBars?: number;
  topBookLevels?: number;
  valueAreaPercent?: number;
  mboEnabled?: boolean;
  now?: () => number;
}

function trimBook(book: BookSnapshot | undefined, depth: number): BookSnapshot | undefined {
  if (!book) return undefined;
  return {
    ...book,
    bids: book.bids.slice(0, depth).map((level) => ({ ...level })),
    asks: book.asks.slice(0, depth).map((level) => ({ ...level })),
  };
}

export class MarketState {
  readonly barEngine: BarEngine;
  private readonly topBookLevels: number;
  private readonly valueAreaPercent: number;
  private readonly now: () => number;
  private instrumentValue?: Instrument;
  private lastTradeValue?: Trade;
  private quoteValue?: Quote;
  private bookValue?: BookSnapshot;
  private profileEngine?: VolumeProfileEngine;
  private profileInstrumentKey?: string;
  private statusValue: ProviderStatus;
  private readonly mboEngine = new MboBookEngine();
  private readonly heatmapEngine = new HeatmapEngine();
  private mboStatusValue: MboStatus;

  constructor(options: MarketStateOptions) {
    this.barEngine = new BarEngine(options.periodSec, options.maxBars ?? 20000);
    this.topBookLevels = options.topBookLevels ?? 10;
    this.valueAreaPercent = options.valueAreaPercent ?? 0.7;
    this.now = options.now ?? (() => Date.now());
    this.mboStatusValue = {
      state: options.mboEnabled ? 'connecting' : 'disabled',
      ordersCount: 0,
    };
    this.mboEngine.setFlowListener((signal) => this.heatmapEngine.recordFlow(signal));
    this.statusValue = {
      provider: options.provider,
      state: 'idle',
      plants: {},
    };
  }

  get instrument(): Instrument | undefined {
    return this.instrumentValue;
  }

  get lastTrade(): Trade | undefined {
    return this.lastTradeValue;
  }

  get quote(): Quote | undefined {
    return this.quoteValue;
  }

  get book(): BookSnapshot | undefined {
    return this.bookValue;
  }

  get status(): ProviderStatus {
    return this.statusValue;
  }

  setInstrument(instrument: Instrument): void {
    this.instrumentValue = instrument;
    this.mboEngine.setMarket(instrument.symbol, instrument.exchange);
    this.heatmapEngine.setInstrument(instrument);
    const instrumentKey = `${instrument.symbol}/${instrument.exchange}/${instrument.tickSize}`;
    if (!this.profileEngine || this.profileInstrumentKey !== instrumentKey) {
      this.profileInstrumentKey = instrumentKey;
      this.profileEngine = new VolumeProfileEngine({
        tickSize: instrument.tickSize,
        valueAreaPercent: this.valueAreaPercent,
        now: this.now,
      });
    }
  }

  get profile(): VolumeProfileEngine | undefined {
    return this.profileEngine;
  }

  getValueArea(): ValueAreaSnapshot | undefined {
    return this.profileEngine?.getSnapshot();
  }

  getValueAreaLevels(): ValueAreaLevel[] {
    return this.profileEngine?.getLevels() ?? [];
  }

  getPreviousValueArea(): PreviousValueAreaSnapshot | undefined {
    return this.profileEngine?.getPreviousValueArea();
  }

  getSessionProfiles() {
    return this.profileEngine?.getSessionProfiles() ?? [];
  }

  getRthStudy() {
    return this.profileEngine?.getRthStudy(this.now());
  }

  addProfileTrade(trade: Trade): FootprintMinute | undefined {
    if (!this.profileEngine || trade.isSnapshot) return undefined;
    const result = this.profileEngine.addTrade(
      trade.price,
      trade.size,
      trade.eventTimeMs,
      this.now(),
      trade.aggressor,
    );
    return result.minute;
  }

  getFootprintMinutes(fromSec = 0, toSec = Number.POSITIVE_INFINITY): FootprintMinute[] {
    return this.profileEngine?.getFootprintMinutes(fromSec, toSec) ?? [];
  }

  seedValueArea(input: {
    levels: ValueAreaLevel[];
    buckets?: ValueAreaBucket[];
    complete: boolean;
    source: ValueAreaSource;
    coverageStartMs?: number;
    session?: SessionWindow;
    nowMs?: number;
  }): void {
    if (!this.profileEngine) return;
    this.profileEngine.seed({
      levels: input.levels,
      buckets: input.buckets,
      complete: input.complete,
      source: input.source,
      coverageStartMs: input.coverageStartMs,
      session: input.session,
      nowMs: input.nowMs ?? this.now(),
    });
  }

  seedPreviousValueArea(input: {
    levels: ValueAreaLevel[];
    buckets?: ValueAreaBucket[];
    session: SessionWindow;
    complete: boolean;
    source: ValueAreaSource;
    nowMs?: number;
  }): void {
    if (!this.profileEngine) return;
    this.profileEngine.seedPrevious({
      levels: input.levels,
      buckets: input.buckets,
      session: input.session,
      complete: input.complete,
      source: input.source,
      nowMs: input.nowMs ?? this.now(),
    });
  }

  seedCompletedSession(input: {
    levels: ValueAreaLevel[];
    buckets?: ValueAreaBucket[];
    session: SessionWindow;
    complete: boolean;
    source: ValueAreaSource;
    nowMs?: number;
    previous?: boolean;
  }): void {
    if (!this.profileEngine) return;
    this.profileEngine.seedCompletedSession({
      levels: input.levels,
      buckets: input.buckets,
      session: input.session,
      complete: input.complete,
      source: input.source,
      nowMs: input.nowMs ?? this.now(),
      previous: input.previous,
    });
  }

  advanceProfileClock(nowMs: number = this.now()): boolean {
    return this.profileEngine?.advanceClock(nowMs) ?? false;
  }

  getNextProfileBoundaryMs(): number | undefined {
    return this.profileEngine?.getNextBoundaryMs(this.now());
  }

  setStatus(status: ProviderStatus): void {
    const next: ProviderStatus = { ...status, plants: { ...status.plants } };
    if (this.bookValue) next.bookState = this.bookValue.state;
    this.statusValue = next;
  }

  setMboStatus(status: MboStatus): void {
    if (status.state !== 'synced') this.heatmapEngine.resetFlowTracking();
    this.mboStatusValue = {
      ...status,
      ordersCount: this.mboEngine.getOrdersCount(),
      sequence: status.sequence ?? this.mboEngine.getSequence(),
    };
  }

  getMboStatus(): MboStatus {
    return {
      ...this.mboStatusValue,
      ordersCount: this.mboEngine.getOrdersCount(),
      sequence: this.mboStatusValue.sequence ?? this.mboEngine.getSequence(),
    };
  }

  loadMboSnapshot(input: {
    symbol: string;
    exchange: string;
    frames: MboSnapshotFrame[];
    sequence?: string;
    updates: MboOrderEvent[];
    timeMs: number;
  }): void {
    // A snapshot is a new book epoch: prior pending consumption/refill cycles
    // cannot be matched safely across the resync.
    this.heatmapEngine.resetFlowTracking();
    this.mboEngine.loadSnapshot(
      input.frames,
      input.sequence,
      input.updates,
      input.timeMs,
      input.symbol,
      input.exchange,
    );
    this.mboStatusValue = {
      state: 'synced',
      symbol: input.symbol || this.instrumentValue?.symbol,
      exchange: input.exchange || this.instrumentValue?.exchange,
      ...(input.sequence ? { sequence: input.sequence } : {}),
      ordersCount: this.mboEngine.getOrdersCount(),
      lastUpdateMs: input.timeMs,
    };
  }

  applyMboUpdates(updates: MboOrderEvent[], sequence: string | undefined, timeMs: number): number {
    const changed = this.mboEngine.applyUpdates(updates, sequence, timeMs);
    if (this.mboStatusValue.state === 'synced') {
      this.mboStatusValue = {
        ...this.mboStatusValue,
        ...(sequence ? { sequence } : {}),
        ordersCount: this.mboEngine.getOrdersCount(),
        lastUpdateMs: timeMs,
      };
    }
    return changed;
  }

  getMboSnapshot(options: MboViewOptions = {}): MboSnapshot {
    const status = this.getMboStatus();
    const view: MboViewOptions = {
      ...options,
      ...(options.tickSize === undefined && this.instrumentValue ? { tickSize: this.instrumentValue.tickSize } : {}),
      nowMs: this.now(),
    };
    return this.mboEngine.getSnapshot(view, status.state, status.detail);
  }

  takeMboActivityBuckets() {
    return this.mboEngine.takeDirtyActivityBuckets();
  }

  getMboActivityBuckets(fromSec = 0, toSec = Number.POSITIVE_INFINITY) {
    return this.mboEngine.getActivityBuckets(fromSec, toSec);
  }

  /** Finalize completed heatmap buckets up to now using the current MBO or L2 book. */
  advanceHeatmap(nowMs: number = this.now()): HeatmapBucket[] {
    return this.heatmapEngine.advance(nowMs, this.buildHeatmapLiquidity());
  }

  getHeatmapBuckets(fromMs = 0, toMs = Number.POSITIVE_INFINITY): HeatmapBucket[] {
    return this.heatmapEngine.getBuckets(fromMs, toMs);
  }

  getHeatmapMemoryCoverage(): HeatmapMemoryCoverage {
    return this.heatmapEngine.getMemoryCoverage();
  }

  private buildHeatmapLiquidity(): HeatmapLiquiditySample | null {
    const instrument = this.instrumentValue;
    if (!instrument) return null;
    const tickSize = Number.isFinite(Number(instrument.tickSize)) && Number(instrument.tickSize) > 0
      ? Number(instrument.tickSize)
      : 0.25;
    const depthTicks = HEATMAP_RECORD_DEPTH_TICKS;
    const tolerance = depthTicks * tickSize + tickSize * 0.5 + 1e-9;

    const l2Synced = this.bookValue?.state === 'synced';
    const mboSynced = this.mboStatusValue.state === 'synced';

    let source: 'mbo' | 'l2';
    let raw: HeatmapLevel[];
    if (mboSynced) {
      source = 'mbo';
      raw = this.mboEngine.getAggregatedLevels();
    } else if (l2Synced && this.bookValue) {
      source = 'l2';
      const byPrice = new Map<number, HeatmapLevel>();
      const add = (price: number, size: number, side: 'bid' | 'ask') => {
        if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(size) || size <= 0) return;
        const key = Number(price.toPrecision(12));
        const entry = byPrice.get(key) ?? { price: key, bid: 0, ask: 0 };
        if (side === 'bid') entry.bid += size;
        else entry.ask += size;
        byPrice.set(key, entry);
      };
      for (const level of this.bookValue.bids ?? []) add(level.price, level.size, 'bid');
      for (const level of this.bookValue.asks ?? []) add(level.price, level.size, 'ask');
      raw = [...byPrice.values()].sort((a, b) => a.price - b.price);
    } else {
      return null;
    }

    const center = this.heatmapReferencePrice(raw);
    if (center === null) return null;
    const levels = raw.filter((level) => Math.abs(level.price - center) <= tolerance);
    return { source, levels, bandLow: center - tolerance, bandHigh: center + tolerance };
  }

  private heatmapReferencePrice(mboLevels: HeatmapLevel[]): number | null {
    const book = this.bookValue;
    if (book?.state === 'synced') {
      const bid = Number(book.bids?.[0]?.price);
      const ask = Number(book.asks?.[0]?.price);
      if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0) return (bid + ask) / 2;
    }
    const last = Number(this.lastTradeValue?.price);
    if (Number.isFinite(last) && last > 0) return last;
    let bestBid: number | null = null;
    let bestAsk: number | null = null;
    for (const level of mboLevels) {
      if (level.bid > 0 && (bestBid === null || level.price > bestBid)) bestBid = level.price;
      if (level.ask > 0 && (bestAsk === null || level.price < bestAsk)) bestAsk = level.price;
    }
    if (bestBid !== null && bestAsk !== null) return (bestBid + bestAsk) / 2;
    return bestBid ?? bestAsk;
  }

  applyTrade(trade: Trade): Bar | null {
    this.lastTradeValue = trade;
    this.statusValue = { ...this.statusValue, lastTradeAt: Date.now() };
    if (trade.isSnapshot) return null;
    this.mboEngine.recordTrade({
      timeMs: trade.eventTimeMs,
      price: trade.price,
      size: trade.size,
      aggressor: trade.aggressor,
    });
    this.heatmapEngine.recordTrade(trade);
    const result = this.barEngine.applyTrade({
      price: trade.price,
      size: trade.size,
      aggressor: trade.aggressor,
      eventTimeMs: trade.eventTimeMs,
    });
    return result?.bar ?? null;
  }

  applyQuote(quote: Quote): void {
    this.quoteValue = quote;
  }

  applyBook(book: BookSnapshot): void {
    this.bookValue = book;
    this.statusValue = { ...this.statusValue, bookState: book.state };
  }

  applyOfficialBar(bar: Bar): Bar | null {
    return this.barEngine.applyOfficialBar(bar);
  }

  loadHistoryBars(bars: Bar[]): Bar[] {
    return this.barEngine.loadHistory(bars);
  }

  getBars(): Bar[] {
    return this.barEngine.getBars();
  }

  getBookDepth(depth: number): BookSnapshot | undefined {
    const limited = Math.max(1, Math.min(500, Math.floor(depth)));
    return trimBook(this.bookValue, limited);
  }

  getPublicState(seq: number, bookDepth = this.topBookLevels): PublicState {
    const state: PublicState = {
      status: { ...this.statusValue, plants: { ...this.statusValue.plants } },
      barPeriod: this.barEngine.getPeriodSec(),
      serverTime: Date.now(),
      seq,
    };
    if (this.instrumentValue) state.instrument = this.instrumentValue;
    if (this.lastTradeValue) state.lastTrade = this.lastTradeValue;
    if (this.quoteValue) state.quote = { ...this.quoteValue };
    const book = trimBook(this.bookValue, bookDepth);
    if (book) state.book = book;
    const valueArea = this.profileEngine?.getSnapshot();
    if (valueArea) state.valueArea = valueArea;
    if (this.profileEngine) state.valueAreaLevels = this.profileEngine.getLevels();
    const previousValueArea = this.profileEngine?.getPreviousValueArea();
    if (previousValueArea) state.previousValueArea = previousValueArea;
    if (this.profileEngine) {
      state.sessionProfiles = this.profileEngine.getSessionProfiles();
      state.sessionLevels = this.profileEngine.getSessionLevels(this.now());
      state.rthStudy = this.profileEngine.getRthStudy(this.now());
    }
    state.mbo = this.getMboStatus();
    return state;
  }

  getSnapshot(seq: number): MarketSnapshot {
    return {
      ...this.getPublicState(seq, this.topBookLevels),
      bars: this.getBars(),
    };
  }
}
