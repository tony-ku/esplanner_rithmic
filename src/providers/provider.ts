import type {
  Bar,
  BookSnapshot,
  Instrument,
  ProviderError,
  ProviderKind,
  ProviderStatus,
  Quote,
  Trade,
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
  | { type: 'status'; status: ProviderStatus }
  | { type: 'error'; error: ProviderError };

export type ProviderListener = (event: ProviderEvent) => void;

export interface MarketDataProvider {
  readonly kind: ProviderKind;
  start(): Promise<Instrument>;
  stop(): Promise<void>;
  loadHistory(request: HistoryRequest): Promise<HistoryResult>;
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
