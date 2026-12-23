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
export type ProfileSessionKind = 'rth' | 'evening';
export type ValueAreaPhase = 'empty' | 'accumulating' | 'between';

export interface ValueAreaSnapshot {
  vpoc: number | null;
  vah: number | null;
  val: number | null;
  totalVolume: number;
  sessionKind?: ProfileSessionKind;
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

/** Final levels of the most recently completed session, retained as chart references. */
export interface PreviousValueAreaSnapshot {
  vpoc: number | null;
  vah: number | null;
  val: number | null;
  totalVolume: number;
  sessionKind: ProfileSessionKind;
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
  complete: boolean;
  source: ValueAreaSource;
  updatedAt: number;
}

/** Per-session profile data for drawing a histogram and developing VPOC line for each session on the chart. */
export interface ValueAreaSessionProfile {
  sessionKey: string;
  sessionKind: ProfileSessionKind;
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
  /** True for the currently active/accumulating session. */
  active: boolean;
  /** True for the most recently completed session (prior-session reference). */
  previous: boolean;
  vpoc: number | null;
  vah: number | null;
  val: number | null;
  totalVolume: number;
  complete: boolean;
  source: ValueAreaSource;
  updatedAt: number;
  vpocHistory: ValueAreaVpocStep[];
  levels: ValueAreaLevel[];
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

export type ActiveTradingSessionKind = 'eth' | 'rth' | 'closed';

/** ETH/overnight session levels (17:00-08:30 CT). */
export interface EthSessionLevelsSnapshot {
  sessionKey: string;
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
  active: boolean;
  complete: boolean;
  source: ValueAreaSource;
  open: number | null;
  high: number | null;
  low: number | null;
  mid: number | null;
  /** Overnight volume point of control (ONVPOC). */
  poc: number | null;
  /** Overnight 70% value-area boundaries from the session profile. */
  vah: number | null;
  val: number | null;
  volume: number;
}

/** RTH/day session levels (08:30-16:00 CT), including Initial Balance. */
export interface RthSessionLevelsSnapshot {
  sessionKey: string;
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
  active: boolean;
  complete: boolean;
  source: ValueAreaSource;
  open: number | null;
  high: number | null;
  low: number | null;
  mid: number | null;
  close: number | null;
  vwap: number | null;
  volume: number;
  ibh: number | null;
  ibl: number | null;
  ibMid: number | null;
  ibRange: number | null;
  /** IBH + 0.5 * IB range. */
  ibHigh15x: number | null;
  /** IBL - 0.5 * IB range. */
  ibLow15x: number | null;
  /** IBH + IB range (one IB range above IBH). */
  ibHigh2x: number | null;
  /** IBL - IB range (one IB range below IBL). */
  ibLow2x: number | null;
  ibStartMs: number;
  ibEndMs: number;
}

export type RthStudyPhase = 'pre' | 'live' | 'post';
export type RthOpenRegime = 'gap_up' | 'gap_down' | 'in_value' | 'out_value';

export type RthStudyTargetKey =
  | 'ethOpen'
  | 'ethHigh'
  | 'ethLow'
  | 'ethMid'
  | 'ethPoc'
  | 'ethVah'
  | 'ethVal'
  | 'ibHigh'
  | 'ibLow'
  | 'ibMid'
  | 'ibHigh15x'
  | 'ibLow15x'
  | 'ibHigh2x'
  | 'ibLow2x'
  | 'prevRthOpen'
  | 'prevRthHigh'
  | 'prevRthLow'
  | 'prevRthClose'
  | 'prevRthMid'
  | 'prevRthPoc'
  | 'prevRthVah'
  | 'prevRthVal';

export interface RthStudyReferenceLevels {
  open: number | null;
  high: number | null;
  low: number | null;
  mid: number | null;
  close: number | null;
  poc: number | null;
  vah: number | null;
  val: number | null;
}

export interface RthStudyIbLevels {
  high: number | null;
  low: number | null;
  mid: number | null;
  high15x: number | null;
  low15x: number | null;
  high2x: number | null;
  low2x: number | null;
}

export interface RthStudyRange {
  rthOpen: number | null;
  rthHigh: number | null;
  rthLow: number | null;
  postIbHigh: number | null;
  postIbLow: number | null;
}

/** RTH-only touch study for the conditional-probabilities panel and chart labels. */
export interface RthStudySnapshot {
  phase: RthStudyPhase;
  rthSessionKey: string | null;
  rthSessionDate: string | null;
  rthStartMs: number | null;
  ibEndMs: number | null;
  rthEndMs: number | null;
  regime: RthOpenRegime | null;
  eth: RthStudyReferenceLevels | null;
  ib: RthStudyIbLevels | null;
  prevRth: RthStudyReferenceLevels | null;
  range: RthStudyRange;
  touched: Record<RthStudyTargetKey, boolean>;
}

/** Full-session VWAP anchored at the 17:00 ETH open and running through 16:00 RTH close. */
export interface FullSessionVwapSnapshot {
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
  value: number | null;
  volume: number;
  complete: boolean;
  source: ValueAreaSource;
  ethSessionKey: string | null;
  rthSessionKey: string | null;
}

export interface RthVwapPoint {
  /** Minute open time, UTC epoch seconds. */
  time: number;
  value: number;
}

export interface RthVwapSeries {
  sessionKey: string;
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
  active: boolean;
  points: RthVwapPoint[];
}

/** Session-derived ETH/RTH levels for the normal candle chart. */
export interface SessionLevelsSnapshot {
  activeKind: ActiveTradingSessionKind;
  eth: EthSessionLevelsSnapshot | null;
  rth: RthSessionLevelsSnapshot | null;
  fullVwap: FullSessionVwapSnapshot | null;
  /** Cumulative day-session VWAP curves for every loaded RTH session. */
  rthVwapSeries: RthVwapSeries[];
  serverTime: number;
}

/** Per-price split volume cell used by footprint charts and TPO profiles. */
export interface FootprintPriceCell {
  price: number;
  /** Aggressive sell volume (traded at the bid). */
  bidVolume: number;
  /** Aggressive buy volume (traded at the ask). */
  askVolume: number;
  /** Volume with no aggressor/rotation classification. */
  neutralVolume: number;
  bidTrades?: number;
  askTrades?: number;
  neutralTrades?: number;
  trades?: number;
}

/** Chronological volume-at-price bucket used to reconstruct the developing VPOC. */
export interface ValueAreaBucket {
  /** Bucket open time, UTC epoch seconds. */
  timeSec: number;
  levels: ValueAreaLevel[];
  /** Optional split footprint cells for the minute. */
  cells?: FootprintPriceCell[];
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  volume?: number;
  trades?: number;
}

/** Canonical one-minute footprint data retained for TPO charts and native split profiles. */
export interface FootprintMinute {
  /** Minute open time, UTC epoch seconds. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades: number;
  levels: FootprintPriceCell[];
  complete: boolean;
  source: ValueAreaSource;
  sessionKey?: string;
  sessionKind?: ProfileSessionKind;
  sessionDate?: string;
  sessionStartMs?: number;
  sessionEndMs?: number;
}

export type FootprintClassificationSource = 'rotation' | 'rithmic';

/** `confirmed` = pivot-anchored swing legs with arm/retrace confirmation; `fast` = legacy N-tick trigger split. */
export type RotationMode = 'confirmed' | 'fast';

/** Chronological print from tick replay or live trades. */
export interface FootprintTick {
  timeMs: number;
  price: number;
  size: number;
  bidVolume: number;
  askVolume: number;
  aggressor?: Aggressor;
}

/** Price-rotation footprint bar (new bar after a confirmed reversal from the bar extreme). */
export interface RotationFootprintBar {
  seq: number;
  sessionKey: string;
  sessionKind: ProfileSessionKind;
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
  direction: 'up' | 'down' | 'undecided';
  startTimeMs: number;
  endTimeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades: number;
  bidVolume: number;
  askVolume: number;
  neutralVolume: number;
  cells: FootprintPriceCell[];
  rotationTicks: number;
  rotationMode: RotationMode;
  minLegTicks: number;
  retracePct: number;
  source: FootprintClassificationSource;
  inProgress: boolean;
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

export type MboSide = 'buy' | 'sell';
export type MboBookState = 'disabled' | 'connecting' | 'syncing' | 'synced' | 'stale' | 'unavailable';

export interface MboOrder {
  orderId: string;
  side: MboSide;
  price: number;
  size: number;
  /** FIFO priority as a decimal string (uint64-safe, compared as BigInt). */
  priority: string;
}

export interface MboSnapshotOrder {
  orderId: string;
  size: number;
  priority: string;
}

export interface MboSnapshotFrame {
  sequence?: string;
  side: MboSide;
  price: number;
  orders: MboSnapshotOrder[];
}

export interface MboOrderEvent {
  updateType: 'new' | 'change' | 'delete';
  side: MboSide;
  price: number;
  prevPrice?: number;
  size: number;
  priority: string;
  orderId: string;
}

/**
 * Normalized order-flow signal emitted by MboBookEngine for downstream
 * analytics (heatmap replenishment cycles). Deltas are signed for pulled size
 * because a later trade print can reclassify a previous pull as consumed.
 */
export interface MboFlowSignal {
  timeMs: number;
  side: MboSide;
  price: number;
  consumedDelta?: number;
  pulledDelta?: number;
  addedDelta?: number;
  refill?: boolean;
  eventType?: 'add' | 'change' | 'consume' | 'pull' | 'refill' | 'reclassify';
}

export interface MboStatus {
  state: MboBookState;
  symbol?: string;
  exchange?: string;
  sequence?: string;
  ordersCount: number;
  lastUpdateMs?: number;
  detail?: string;
}

export interface MboLevelActivity {
  windowMs: number;
  addedSize: number;
  addedOrders: number;
  removedSize: number;
  removedOrders: number;
  changedOrders: number;
  consumedSize: number;
  pulledSize: number;
  /** pulledSize / (pulledSize + consumedSize); 0 when no size was removed. */
  pullRatio: number;
  refillCount: number;
  largestOrderSize: number;
  buyVolume: number;
  sellVolume: number;
  lastEventType?: 'add' | 'change' | 'consume' | 'pull' | 'refill';
  lastEventAtMs?: number;
}

export interface MboLevel {
  price: number;
  size: number;
  orderCount: number;
  /** FIFO order preview (capped by the snapshot `orders` limit). */
  orders: MboOrder[];
  ordersTruncated?: boolean;
  /** Largest resting orders at this level, sorted by size descending. */
  largestOrders?: MboOrder[];
  activity?: MboLevelActivity;
}

export interface MboActivityCell {
  price: number;
  bidAddedSize: number;
  bidRemovedSize: number;
  bidConsumedSize: number;
  bidPulledSize: number;
  bidRefillCount: number;
  askAddedSize: number;
  askRemovedSize: number;
  askConsumedSize: number;
  askPulledSize: number;
  askRefillCount: number;
  buyVolume: number;
  sellVolume: number;
  unknownVolume: number;
  trades: number;
  lastAtMs: number;
}

export interface MboActivityBucket {
  /** Bucket open time, UTC epoch seconds (1-second resolution for footprint bar alignment). */
  time: number;
  levels: MboActivityCell[];
}

export interface MboSnapshot {
  symbol: string;
  exchange: string;
  state: MboBookState;
  sequence?: string;
  lastUpdateMs?: number;
  ordersCount: number;
  bids: MboLevel[];
  asks: MboLevel[];
  detail?: string;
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
  /** Sorted current-session volume-at-price levels for the profile histogram. */
  valueAreaLevels?: ValueAreaLevel[];
  previousValueArea?: PreviousValueAreaSnapshot;
  /** All loaded session profiles (older, previous, and active) for per-session chart overlays. */
  sessionProfiles?: ValueAreaSessionProfile[];
  /** ETH/RTH session levels, Initial Balance, Full VWAP and historical RTH VWAP curves. */
  sessionLevels?: SessionLevelsSnapshot;
  /** RTH-only touch study used by the conditional-probabilities panel and level strike-through. */
  rthStudy?: RthStudySnapshot;
  status: ProviderStatus;
  /** MBO/DBO book status summary (the full order book is served via /api/mbo and WS mbo messages). */
  mbo?: MboStatus;
  barPeriod: number;
  serverTime: number;
  seq: number;
}

export interface MarketSnapshot extends PublicState {
  bars: Bar[];
}
