import { BarEngine } from './barEngine.js';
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
    if (this.profileEngine) state.sessionProfiles = this.profileEngine.getSessionProfiles();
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
