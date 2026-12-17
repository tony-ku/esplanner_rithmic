export type ProviderKind = 'rprotocol' | 'plugin';

export type Aggressor = 'buy' | 'sell' | 'unknown';

export interface Instrument {
  symbol: string;
  exchange: string;
  displaySymbol: string;
  description?: string;
  currency?: string;
  tickSize: number;
  tickValue?: number;
  pricePrecision: number;
  expirationDate?: string;
  tickSizeType?: string;
  priceDisplayFormat?: string;
  source: ProviderKind | 'config';
}

export interface QuoteSide {
  price: number;
  size: number;
  orders?: number;
  implicitSize?: number;
}

export interface Quote {
  symbol: string;
  exchange: string;
  bid?: QuoteSide;
  ask?: QuoteSide;
  leanPrice?: number;
  timeMs: number;
  isSnapshot?: boolean;
}

export interface Trade {
  seq: number;
  symbol: string;
  exchange: string;
  price: number;
  size: number;
  aggressor: Aggressor;
  eventTimeMs: number;
  gatewayTimeMs: number;
  sourceTimeMs?: number;
  cumulativeVolume?: number;
  netChange?: number;
  percentChange?: number;
  vwap?: number;
  exchangeOrderId?: string;
  aggressorExchangeOrderId?: string;
  /** True when this is the initial database snapshot seed, never a new print. */
  isSnapshot?: boolean;
}

export interface BookLevel {
  price: number;
  size: number;
  orders: number;
  implicitSize: number;
}

export type BookState = 'synced' | 'stale' | 'unavailable';

export interface BookSnapshot {
  symbol: string;
  exchange: string;
  bids: BookLevel[];
  asks: BookLevel[];
  timeMs: number;
  state: BookState;
  updateType?: number;
}

export type BarStatus = 'live' | 'official';
export type BarSource = 'ticks' | 'rithmic-history' | 'rithmic-live';

export type ValueAreaSource = 'rithmic-profile' | 'rithmic-ticks' | 'rithmic-profile+ticks' | 'live';
export type ValueAreaPhase = 'empty' | 'accumulating' | 'frozen';

export interface ValueAreaSnapshot {
  vpoc: number | null;
  vah: number | null;
  val: number | null;
  totalVolume: number;
  sessionDate?: string;
  sessionStartMs?: number;
  sessionEndMs?: number;
  phase: ValueAreaPhase;
  complete: boolean;
  coverageStartMs?: number;
  source: ValueAreaSource;
  updatedAt: number;
  /** Developing VPOC step transitions in time order (only when the level changes). */
  vpocHistory: ValueAreaVpocStep[];
}

export interface ValueAreaVpocStep {
  /** Transition timestamp, UTC epoch milliseconds. */
  timeMs: number;
  price: number;
}

export interface ValueAreaLevel {
  price: number;
  volume: number;
}

/** Chronological volume-at-price bucket used to reconstruct the developing VPOC. */
export interface ValueAreaBucket {
  /** Bucket open time, UTC epoch seconds. */
  timeSec: number;
  levels: ValueAreaLevel[];
}

export interface Bar {
  time: number; // bar open, UTC epoch seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades: number;
  buyVolume: number;
  sellVolume: number;
  vwap?: number;
  status: BarStatus;
  source: BarSource;
}

export type ProviderState =
  | 'idle'
  | 'connecting'
  | 'authenticating'
  | 'backfilling'
  | 'live'
  | 'degraded'
  | 'reconnecting'
  | 'auth_failed'
  | 'displaced'
  | 'stopped';

export type PlantState =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'ready'
  | 'reconnecting'
  | 'auth_failed'
  | 'displaced'
  | 'stopped';

export interface ProviderError {
  code: string;
  message: string;
  retryable: boolean;
  at: number;
}

export interface ProviderStatus {
  provider: ProviderKind;
  state: ProviderState;
  plants: Record<string, PlantState>;
  detail?: string;
  error?: ProviderError;
  lastMessageAt?: number;
  lastTradeAt?: number;
  historyAvailable?: boolean | null;
  bookState?: BookState;
  connectedAt?: number;
}

export interface PublicState {
  instrument?: Instrument;
  lastTrade?: Trade;
  quote?: Quote;
  book?: BookSnapshot;
  valueArea?: ValueAreaSnapshot;
  status: ProviderStatus;
  barPeriod: number;
  serverTime: number;
  seq: number;
}

export interface MarketSnapshot extends PublicState {
  bars: Bar[];
}
