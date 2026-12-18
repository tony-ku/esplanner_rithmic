import type {
  Bar,
  BookSnapshot,
  FootprintTick,
  Instrument,
  MboOrderEvent,
  MboSnapshotFrame,
  MboStatus,
  ProviderError,
  ProviderKind,
  ProviderStatus,
  Quote,
  Trade,
  ValueAreaBucket,
  ValueAreaLevel,
  ValueAreaSource,
} from '../domain/types.js';

export class ProviderException extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = 'ProviderException';
    this.code = code;
    this.retryable = retryable;
  }

  toProviderError(): ProviderError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      at: Date.now(),
    };
  }
}

export interface HistoryRequest {
  symbol: string;
  exchange: string;
  periodSec: number;
  fromSec: number;
  toSec: number;
}

export interface HistoryResult {
  bars: Bar[];
  complete: boolean;
  pages: number;
}

export interface VolumeProfileRequest {
  symbol: string;
  exchange: string;
  /** Inclusive start second. */
  fromSec: number;
  /** Inclusive end second. */
  toSec: number;
  mode: 'native-first' | 'ticks-only';
}

export interface VolumeProfileSlice {
  symbol: string;
  exchange: string;
  fromSec: number;
  toSec: number;
  levels: ValueAreaLevel[];
  /** Chronological buckets (native profile minutes and/or aggregated tick minutes). */
  buckets?: ValueAreaBucket[];
  complete: boolean;
  source: ValueAreaSource;
  pages: number;
  coverageStartMs?: number;
}

export interface FootprintTicksRequest {
  symbol: string;
  exchange: string;
  /** Inclusive first second of the tape range (including lookback warm-up if requested). */
  fromSec: number;
  /** Inclusive last second of the tape range. */
  toSec: number;
}

export interface FootprintTicksResult {
  ticks: FootprintTick[];
  complete: boolean;
  pages: number;
}

export interface ProviderSnapshot {
  instrument?: Instrument;
  lastTrade?: Trade;
  quote?: Quote;
  book?: BookSnapshot;
}

export type ProviderEvent =
  | { type: 'instrument'; instrument: Instrument }
  | { type: 'trade'; trade: Trade }
  | { type: 'quote'; quote: Quote }
  | { type: 'book'; book: BookSnapshot }
  | { type: 'officialBar'; bar: Bar }
  | { type: 'mboStatus'; status: MboStatus }
  | {
      type: 'mboSnapshot';
      symbol: string;
      exchange: string;
      frames: MboSnapshotFrame[];
      sequence?: string;
      updates: MboOrderEvent[];
      timeMs: number;
    }
  | { type: 'mboUpdate'; updates: MboOrderEvent[]; sequence?: string; timeMs: number }
  | { type: 'streamReady'; atMs: number }
  | { type: 'status'; status: ProviderStatus }
  | { type: 'error'; error: ProviderError };

export type ProviderListener = (event: ProviderEvent) => void;

export interface MarketDataProvider {
  readonly kind: ProviderKind;
  start(): Promise<Instrument>;
  stop(): Promise<void>;
  loadHistory(request: HistoryRequest): Promise<HistoryResult>;
  loadVolumeProfile?(request: VolumeProfileRequest): Promise<VolumeProfileSlice>;
  loadFootprintTicks?(request: FootprintTicksRequest): Promise<FootprintTicksResult>;
  on(listener: ProviderListener): () => void;
  getStatus(): ProviderStatus;
  getSnapshot(): ProviderSnapshot;
}

export class ProviderEventBus {
  private readonly listeners = new Set<ProviderListener>();

  on(listener: ProviderListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: ProviderEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A faulty listener must never break the feed.
      }
    }
  }
}
