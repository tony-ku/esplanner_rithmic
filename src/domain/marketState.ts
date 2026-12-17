import { BarEngine } from './barEngine.js';
import type {
  Bar,
  BookSnapshot,
  Instrument,
  MarketSnapshot,
  ProviderKind,
  ProviderStatus,
  PublicState,
  Quote,
  Trade,
} from './types.js';

export interface MarketStateOptions {
  provider: ProviderKind;
  periodSec: number;
  maxBars?: number;
  topBookLevels?: number;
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
  private instrumentValue?: Instrument;
  private lastTradeValue?: Trade;
  private quoteValue?: Quote;
  private bookValue?: BookSnapshot;
  private statusValue: ProviderStatus;

  constructor(options: MarketStateOptions) {
    this.barEngine = new BarEngine(options.periodSec, options.maxBars ?? 20000);
    this.topBookLevels = options.topBookLevels ?? 10;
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
  }

  setStatus(status: ProviderStatus): void {
    const next: ProviderStatus = { ...status, plants: { ...status.plants } };
    if (this.bookValue) next.bookState = this.bookValue.state;
    this.statusValue = next;
  }

  applyTrade(trade: Trade): Bar | null {
    this.lastTradeValue = trade;
    this.statusValue = { ...this.statusValue, lastTradeAt: Date.now() };
    if (trade.isSnapshot) return null;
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
    return state;
  }

  getSnapshot(seq: number): MarketSnapshot {
    return {
      ...this.getPublicState(seq, this.topBookLevels),
      bars: this.getBars(),
    };
  }
}
