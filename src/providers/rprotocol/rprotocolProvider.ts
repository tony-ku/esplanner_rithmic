import fs from 'node:fs';
import type { Logger } from '../../logging.js';
import { BookEngine } from '../../domain/bookEngine.js';
import { decimalsForTickSize, priceToTicks, ticksToPrice } from '../../domain/price.js';
import { normalizeRithmicSplit } from '../../domain/footprint.js';
import { QuoteState } from '../../domain/quoteState.js';
import { TRADE_PRESENCE, TradeState, chooseEventTimeMs, type TradeStateApplyResult } from '../../domain/tradeState.js';
import type {
  Bar,
  BookSnapshot,
  FootprintPriceCell,
  FootprintTick,
  Instrument,
  MboOrderEvent,
  MboSnapshotFrame,
  MboStatus,
  PlantState,
  ProviderError,
  ProviderState,
  ProviderStatus,
  Quote,
  Trade,
  ValueAreaBucket,
  ValueAreaLevel,
} from '../../domain/types.js';
import {
  ProviderEventBus,
  ProviderException,
  type FootprintTicksRequest,
  type FootprintTicksResult,
  type HistoryRequest,
  type HistoryResult,
  type MarketDataProvider,
  type ProviderListener,
  type ProviderSnapshot,
  type VolumeProfileRequest,
  type VolumeProfileSlice,
} from '../provider.js';
import {
  decodeDepthByOrder,
  decodeDepthByOrderSnapshot,
  decodeFrontMonthContract,
  decodeLastTrade,
  decodeOrderBook,
  isDepthByOrderTerminalFrame,
  decodeReferenceData,
  decodeTickBarReplay,
  decodeTimeBar,
  decodeVolumeProfileMinuteBar,
  decodeBestBidOffer,
  instrumentFromReference,
  type ReferenceData,
} from './decoder.js';
import type { DecodedFrame } from './framing.js';
import {
  isReplayTerminalFrame,
  isReplayTruncationNotice,
  replayHistory,
  type HistoryPageRequest,
} from './history.js';
import {
  ALL_MARKET_DATA_BITS,
  INFRA_TYPE,
  REQUEST_ACTION,
  buildDepthByOrderSnapshotPayload,
  buildDepthByOrderUpdatesPayload,
  buildFrontMonthPayload,
  buildMarketDataUpdatePayload,
  buildReferenceDataPayload,
  buildResumeBarsPayload,
  buildTickBarReplayPayload,
  buildTimeBarReplayPayload,
  buildTimeBarUpdatePayload,
  buildVolumeProfileRequestPayload,
} from './messages.js';
import type { ProtoObject } from './proto.js';
import { PlantConnection } from './plantConnection.js';
import { assertRpSuccess, isRpSuccess, rpCodeArray, rpFailure } from './rp.js';

export interface RProtocolProviderOptions {
  wsUrl: string;
  caFile?: string;
  systemName: string;
  user: string;
  password: string;
  appName?: string;
  appVersion?: string;
  symbolMode: 'explicit' | 'front-month';
  symbol: string;
  exchange: string;
  fallbackTickSize?: number;
  historyHours: number;
  periodSec: number;
  logger: Logger;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  requestTimeoutMs?: number;
  stableResetMs?: number;
  historyPageLimit?: number;
  historyMaxPages?: number;
  historyWaitMs?: number;
  liveTimeBars?: boolean;
  /** Subscribe to Depth-by-Order (MBO) on the Ticker Plant when entitled. */
  mboEnabled?: boolean;
  /** Internal/test hint: a 207 page at/above this size is treated as capped. */
  tickReplayPageHint?: number;
}

interface ReplayCollector {
  frames: ProtoObject[];
  resolve: (frames: ProtoObject[]) => void;
  reject: (error: ProviderException) => void;
  timer: NodeJS.Timeout;
}

interface ProfileMinuteAccumulator {
  timeSec: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  firstFrameTime?: number;
  lastFrameTime?: number;
  volume: number;
  trades: number;
  cells: Map<number, FootprintPriceCell>;
}

interface StreamCollector {
  id: string;
  kind: 'tick' | 'profile';
  onData: (message: ProtoObject) => void;
  resolve: () => void;
  reject: (error: ProviderException) => void;
  timer: NodeJS.Timeout;
  idleTimeoutMs: number;
  usedResumeKeys: Set<string>;
}

function toProviderException(error: unknown, fallbackCode: string, fallbackRetryable: boolean): ProviderException {
  if (error instanceof ProviderException) return error;
  return new ProviderException(fallbackCode, error instanceof Error ? error.message : String(error), fallbackRetryable);
}

function errorAt(error: ProviderException): ProviderError {
  return error.toProviderError();
}

function compareDecimalStrings(a: string, b: string): number {
  try {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  } catch {
    return a < b ? -1 : a > b ? 1 : 0;
  }
}

export class RProtocolProvider implements MarketDataProvider {
  readonly kind = 'rprotocol' as const;
  private readonly opts: RProtocolProviderOptions;
  private readonly logger: Logger;
  private readonly bus = new ProviderEventBus();
  private readonly ticker: PlantConnection;
  private readonly history: PlantConnection;
  private readonly tradeState = new TradeState();
  private readonly quoteState = new QuoteState();

  private instrumentValue?: Instrument;
  private bookEngine?: BookEngine;
  private lastTradeValue?: Trade;
  private quoteValue?: Quote;
  private bookValue?: BookSnapshot;
  private tradeSeq = 0;
  private targetSymbol?: string;
  private targetExchange?: string;
  private phase: 'idle' | 'starting' | 'live' = 'idle';
  private started = false;
  private stopping = false;
  private stopped = false;
  private everTickerReady = false;
  private tickerSubscribed = false;
  private historyLiveSubscribed = false;
  private historyLiveSubscribing = false;
  private historyLoadRequested = false;
  private historyAvailable: boolean | null = null;
  private tickerError?: ProviderException;
  private historyPlantError?: ProviderException;
  private historyReplayError?: ProviderException;
  private historyLiveError?: ProviderException;
  private lastMessageAt = 0;
  private lastTradeAt = 0;
  private connectedAt?: number;
  private startupFromSec?: number;
  private watermarkOfficialClose?: number;
  private gapBackfillInFlight = false;
  private gapBackfillQueued = false;
  private instrumentEmitted = false;
  private readonly historyWaiters = new Set<() => void>();
  private readonly replayCollectors = new Map<string, ReplayCollector>();
  private readonly streamCollectors = new Map<string, StreamCollector>();
  private readonly mboEnabled: boolean;
  private mboGeneration = 0;
  private mboSubscribing = false;
  private mboSubscribed = false;
  private mboSyncing = false;
  private mboSnapshotRequestId?: string;
  private mboSnapshotFrames: MboSnapshotFrame[] = [];
  private mboBufferedBatches: Array<{ sequence?: string; updates: MboOrderEvent[] }> = [];
  private mboSnapshotSequence?: string;
  private mboLastSequence?: string;
  private mboSnapshotTimer?: ReturnType<typeof setTimeout>;
  private mboResyncTimer?: ReturnType<typeof setTimeout>;
  private mboStatus: MboStatus;
  private status: ProviderStatus;

  constructor(options: RProtocolProviderOptions) {
    this.opts = options;
    this.logger = options.logger.child('rprotocol');
    this.mboEnabled = options.mboEnabled === true;
    this.mboStatus = {
      state: this.mboEnabled ? 'connecting' : 'disabled',
      ordersCount: 0,
    };

    const loginBase = {
      user: options.user,
      password: options.password,
      systemName: options.systemName,
      appName: options.appName ?? 'rithmic-live-chart',
      appVersion: options.appVersion ?? '0.1.0',
    };
    const common = {
      url: options.wsUrl,
      ca: this.loadCa(options),
      logger: this.logger,
      reconnectBaseMs: options.reconnectBaseMs,
      reconnectMaxMs: options.reconnectMaxMs,
      requestTimeoutMs: options.requestTimeoutMs,
      stableResetMs: options.stableResetMs,
      login: { ...loginBase, appVersion: loginBase.appVersion },
    };

    this.ticker = new PlantConnection({
      ...common,
      name: 'ticker',
      infraType: INFRA_TYPE.TICKER_PLANT,
      login: { ...loginBase, aggregatedQuotes: false },
    });
    this.history = new PlantConnection({
      ...common,
      name: 'history',
      infraType: INFRA_TYPE.HISTORY_PLANT,
      login: { ...loginBase },
    });

    if (options.symbolMode === 'explicit') {
      this.targetSymbol = options.symbol.toUpperCase();
      this.targetExchange = options.exchange.toUpperCase();
    }

    this.status = {
      provider: 'rprotocol',
      state: 'idle',
      plants: { ticker: 'disconnected', history: 'disconnected' },
      historyAvailable: null,
    };

    this.ticker.setCallbacks({
      onState: (state, error) => this.handleTickerState(state, error),
      onReady: async () => this.handleTickerReady(),
      onDown: (error) => this.handleTickerDown(error),
      onFrame: (frame) => this.handleTickerFrame(frame),
      onReject: (rp) => this.logger.warn('Ticker Plant reject frame', { rp_code: rp }),
    });

    this.history.setCallbacks({
      onState: (state, error) => this.handleHistoryState(state, error),
      onReady: async () => this.handleHistoryReady(),
      onDown: (error) => this.handleHistoryDown(error),
      onFrame: (frame) => this.handleHistoryFrame(frame),
      onReject: (rp) => this.logger.warn('History Plant reject frame', { rp_code: rp }),
    });
  }

  on(listener: ProviderListener): () => void {
    return this.bus.on(listener);
  }

  getStatus(): ProviderStatus {
    return { ...this.status, plants: { ...this.status.plants } };
  }

  getSnapshot(): ProviderSnapshot {
    const snapshot: ProviderSnapshot = {};
    if (this.instrumentValue) snapshot.instrument = this.instrumentValue;
    if (this.lastTradeValue) snapshot.lastTrade = this.lastTradeValue;
    if (this.quoteValue) snapshot.quote = this.quoteValue;
    if (this.bookValue) snapshot.book = this.bookValue;
    return snapshot;
  }

  async start(): Promise<Instrument> {
    if (this.started) {
      if (!this.instrumentValue) throw new ProviderException('START_IN_PROGRESS', 'Provider is already starting', false);
      return this.instrumentValue;
    }
    this.started = true;
    this.stopping = false;
    this.stopped = false;
    this.phase = 'starting';
    const nowSec = Math.floor(Date.now() / 1000);
    this.startupFromSec = nowSec - Math.max(1, this.opts.historyHours) * 3600;
    this.recomputeStatus();

    // History is optional for live ticks: start it independently and tolerate its failure.
    void this.history.start().catch((error: unknown) => {
      const pe = toProviderException(error, 'HISTORY_START_FAILED', true);
      if (pe.code !== 'STOPPED') {
        this.historyPlantError = pe;
        this.historyAvailable = false;
        this.logger.warn('History Plant failed to start', { code: pe.code, error: pe.message });
        this.bus.emit({ type: 'error', error: errorAt(pe) });
      }
      this.notifyHistoryWaiters();
      this.recomputeStatus();
    });

    try {
      await this.ticker.start();
    } catch (error) {
      const pe = toProviderException(error, 'TICKER_START_FAILED', false);
      this.phase = 'idle';
      this.logger.error('Ticker Plant failed to start', { code: pe.code, error: pe.message });
      void this.history.stop().catch(() => undefined);
      this.recomputeStatus();
      throw pe;
    }

    await this.waitForHistoryReady(this.opts.historyWaitMs ?? 8000);

    if (this.stopping) {
      throw new ProviderException('STOPPED', 'Provider stopped during startup', false);
    }
    if (!this.instrumentValue) {
      throw new ProviderException('INSTRUMENT_UNAVAILABLE', 'Instrument resolution did not complete', false);
    }

    if (!this.instrumentEmitted) {
      this.instrumentEmitted = true;
      this.bus.emit({ type: 'instrument', instrument: this.instrumentValue });
    }

    this.recomputeStatus();
    this.logger.info('R|Protocol provider streaming', {
      symbol: this.instrumentValue.symbol,
      exchange: this.instrumentValue.exchange,
      tickSize: this.instrumentValue.tickSize,
    });
    return this.instrumentValue;
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.resetMboState();
    this.rejectAllCollectors(new ProviderException('STOPPED', 'Provider stopped', false));
    this.notifyHistoryWaiters();

    if (this.ticker.isReady() && this.tickerSubscribed) {
      try {
        const ack = await this.ticker.request(
          'RequestMarketDataUpdate',
          buildMarketDataUpdatePayload({
            symbol: this.targetSymbol ?? this.opts.symbol,
            exchange: this.targetExchange ?? this.opts.exchange,
            request: REQUEST_ACTION.UNSUBSCRIBE,
            updateBits: ALL_MARKET_DATA_BITS,
          }),
          { expectTemplateId: 101, timeoutMs: 1000 },
        );
        if (!isRpSuccess(ack.rp_code)) this.logger.debug('Market data unsubscribe was not acknowledged as success');
      } catch {
        // Best-effort during shutdown.
      }
    }
    if (this.history.isReady() && this.historyLiveSubscribed && this.targetSymbol && this.targetExchange) {
      try {
        await this.history.request(
          'RequestTimeBarUpdate',
          buildTimeBarUpdatePayload({
            symbol: this.targetSymbol,
            exchange: this.targetExchange,
            periodSec: this.opts.periodSec,
            request: REQUEST_ACTION.UNSUBSCRIBE,
          }),
          { expectTemplateId: 201, timeoutMs: 1000 },
        );
      } catch {
        // Best-effort during shutdown.
      }
    }

    await Promise.allSettled([this.ticker.stop(), this.history.stop()]);
    this.rejectAllCollectors(new ProviderException('STOPPED', 'Provider stopped', false));
    this.stopped = true;
    this.tickerSubscribed = false;
    this.historyLiveSubscribed = false;
    this.recomputeStatus();
    this.logger.info('R|Protocol provider stopped');
  }

  async loadHistory(request: HistoryRequest): Promise<HistoryResult> {
    this.historyLoadRequested = true;
    this.phase = 'starting';
    this.recomputeStatus();

    if (!this.history.isReady()) {
      // start() already waited historyWaitMs. If History is still down, continue live and let
      // handleHistoryReady() backfill from startupFromSec once it connects.
      this.historyAvailable = false;
      this.phase = 'live';
      this.recomputeStatus();
      return { bars: [], complete: false, pages: 0 };
    }

    const pageLimit = this.opts.historyPageLimit ?? 10000;
    const maxPages = this.opts.historyMaxPages ?? 10;

    try {
      const result = await replayHistory(
        {
          symbol: request.symbol,
          exchange: request.exchange,
          periodSec: request.periodSec,
          fromSec: request.fromSec,
          toSec: request.toSec,
        },
        {
          pageLimit,
          maxPages,
          logger: this.logger,
          requestPage: (page) => this.requestHistoryPage(page),
        },
      );

      this.updateWatermarkFromBars(result.bars);
      this.phase = 'live';
      this.historyAvailable = true;
      if (result.complete) {
        this.historyReplayError = undefined;
      } else {
        this.historyReplayError = new ProviderException(
          'HISTORY_INCOMPLETE',
          `Historical replay was truncated after ${result.pages} page(s)`,
          true,
        );
        this.bus.emit({ type: 'error', error: errorAt(this.historyReplayError) });
      }
      this.recomputeStatus();
      return result;
    } catch (error) {
      const pe = toProviderException(error, 'HISTORY_REPLAY_FAILED', true);
      this.phase = 'live';
      this.historyAvailable = false;
      this.historyReplayError = pe;
      this.logger.warn('Historical replay failed; continuing with live ticks only', {
        code: pe.code,
        error: pe.message,
      });
      this.bus.emit({ type: 'error', error: errorAt(pe) });
      this.recomputeStatus();
      return { bars: [], complete: false, pages: 0 };
    }
  }

  async loadVolumeProfile(request: VolumeProfileRequest): Promise<VolumeProfileSlice> {
    const symbol = request.symbol.toUpperCase();
    const exchange = request.exchange.toUpperCase();
    const fromSec = Math.floor(request.fromSec);
    const toSec = Math.floor(request.toSec);
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || toSec < fromSec) {
      return {
        symbol,
        exchange,
        fromSec,
        toSec,
        levels: [],
        buckets: [],
        complete: true,
        source: request.mode === 'ticks-only' ? 'rithmic-ticks' : 'rithmic-profile',
        pages: 0,
      };
    }

    if (!this.history.isReady()) {
      const ready = await this.waitForHistoryReady(Math.min(this.opts.historyWaitMs ?? 8000, 3000));
      if (!ready) {
        throw new ProviderException('HISTORY_NOT_READY', 'History Plant is not ready for volume profile', true);
      }
    }

    if (request.mode === 'ticks-only') {
      const tick = await this.loadTickProfile(symbol, exchange, fromSec, toSec);
      return {
        symbol,
        exchange,
        fromSec,
        toSec,
        levels: tick.levels,
        buckets: tick.buckets,
        complete: true,
        source: 'rithmic-ticks',
        pages: 1,
      };
    }

    // Native minute profiles cover complete minutes; the current partial minute
    // (or any non-minute tail) is filled with 1-tick replay. If the native
    // endpoint is unavailable/empty/invalid, fall back to full tick replay.
    const nativeEndSec = Math.floor((toSec + 1) / 60) * 60;
    if (nativeEndSec <= fromSec) {
      const tick = await this.loadTickProfile(symbol, exchange, fromSec, toSec);
      return {
        symbol,
        exchange,
        fromSec,
        toSec,
        levels: tick.levels,
        buckets: tick.buckets,
        complete: true,
        source: 'rithmic-ticks',
        pages: 1,
      };
    }

    const tickSize = this.profileTickSize();
    try {
      const native = await this.loadNativeProfile(symbol, exchange, fromSec, nativeEndSec);
      const merged = new Map<number, number>();
      this.mergeProfileLevels(merged, native.levels, tickSize);
      let usedTicks = false;
      let tickBuckets: ValueAreaBucket[] = [];
      const remainderStart = Math.max(fromSec, nativeEndSec);
      if (remainderStart <= toSec) {
        const tick = await this.loadTickProfile(symbol, exchange, remainderStart, toSec);
        this.mergeProfileLevels(merged, tick.levels, tickSize);
        tickBuckets = tick.buckets;
        usedTicks = true;
      }
      return {
        symbol,
        exchange,
        fromSec,
        toSec,
        levels: this.profileMapToLevels(merged, tickSize),
        buckets: this.combineBuckets(tickSize, native.buckets, tickBuckets),
        complete: true,
        source: usedTicks ? 'rithmic-profile+ticks' : 'rithmic-profile',
        pages: 1,
      };
    } catch (error) {
      const pe = toProviderException(error, 'PROFILE_NATIVE_FAILED', true);
      this.logger.warn('Rithmic volume-profile minutes unavailable; falling back to 1-tick replay', {
        code: pe.code,
        error: pe.message,
        fromSec,
        toSec,
      });
      const tick = await this.loadTickProfile(symbol, exchange, fromSec, toSec);
      return {
        symbol,
        exchange,
        fromSec,
        toSec,
        levels: tick.levels,
        buckets: tick.buckets,
        complete: true,
        source: 'rithmic-ticks',
        pages: 1,
      };
    }
  }
  private async requestFootprintTickBatch(
    symbol: string,
    exchange: string,
    requestFromSec: number,
    requestToSec: number,
    minTimeMs: number,
    maxTimeMsExclusive: number,
  ): Promise<FootprintTick[]> {
    const ticks: FootprintTick[] = [];
    await this.requestStreamReplay(
      'tick',
      'RequestTickBarReplay',
      // Do NOT set user_max_count here: Rithmic treats it as a hard cap on
      // returned ticks and terminates successfully at the cap (silently
      // truncating the tape). The server's own truncation notice/resume flow
      // handles its internal limits; loadFootprintTicks below also pages by
      // time when the server caps a response without a notice.
      buildTickBarReplayPayload({
        symbol,
        exchange,
        fromSec: requestFromSec,
        toSec: requestToSec,
        resumeBars: true,
      }),
      (message) => {
        const print = decodeTickBarReplay(message);
        if (!print) return;
        if (print.timeMs < minTimeMs || print.timeMs >= maxTimeMsExclusive) return;
        ticks.push({
          timeMs: print.timeMs,
          price: print.price,
          size: print.size,
          bidVolume: print.bidVolume,
          askVolume: print.askVolume,
        });
      },
      30000,
    );
    return ticks;
  }

  /** Streaming 1-trade tick replay used for price-rotation footprint bars. */
  async loadFootprintTicks(request: FootprintTicksRequest): Promise<FootprintTicksResult> {
    const symbol = request.symbol.toUpperCase();
    const exchange = request.exchange.toUpperCase();
    const fromSec = Math.floor(request.fromSec);
    const toSec = Math.floor(request.toSec);
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || toSec < fromSec || fromSec <= 0) {
      return { ticks: [], complete: true, pages: 0 };
    }
    if (!this.history.isReady()) {
      const ready = await this.waitForHistoryReady(Math.min(this.opts.historyWaitMs ?? 8000, 3000));
      if (!ready) {
        throw new ProviderException('HISTORY_NOT_READY', 'History Plant is not ready for footprint ticks', true);
      }
    }
    const startedMs = Date.now();
    const minMs = fromSec * 1000;
    const maxMsExclusive = (toSec + 1) * 1000;
    const capHint = Math.max(1, this.opts.tickReplayPageHint ?? 9000);
    const maxPages = 80;
    const pages: FootprintTick[][] = [];
    let pageCount = 0;
    let complete = true;

    const firstBatch = await this.requestFootprintTickBatch(
      symbol,
      exchange,
      fromSec,
      toSec,
      minMs,
      maxMsExclusive,
    );
    pageCount += 1;
    if (firstBatch.length > 0) {
      pages.push(firstBatch);
      let earliestMs = firstBatch[0].timeMs;
      let latestMs = firstBatch[0].timeMs;
      for (const tick of firstBatch) {
        if (tick.timeMs < earliestMs) earliestMs = tick.timeMs;
        if (tick.timeMs > latestMs) latestMs = tick.timeMs;
      }
      // If a server silently caps a replay at N ticks without a truncation
      // notice, detect it by page size and continue fetching the missing time
      // range (newest-first or oldest-first depending on what came back).
      if (firstBatch.length >= capHint) {
        const headGap = earliestMs - minMs;
        const tailGap = maxMsExclusive - 1 - latestMs;
        if (headGap > 1000 || tailGap > 1000) {
          if (tailGap <= headGap) {
          // Server returned the newest N ticks up to finish_index: page backwards.
          let cutoffMs = earliestMs;
          while (pageCount < maxPages) {
            const nextToSec = Math.floor((cutoffMs - 1) / 1000);
            if (nextToSec < fromSec) break;
            const batch = await this.requestFootprintTickBatch(
              symbol,
              exchange,
              fromSec,
              nextToSec,
              minMs,
              cutoffMs,
            );
            pageCount += 1;
            if (batch.length === 0) break;
            pages.push(batch);
            let pageEarliest = batch[0].timeMs;
            for (const tick of batch) if (tick.timeMs < pageEarliest) pageEarliest = tick.timeMs;
            if (pageEarliest <= minMs) break;
            if (pageEarliest >= cutoffMs) break;
            cutoffMs = pageEarliest;
          }
          } else {
            // Server returned the oldest N ticks from start_index: page forwards.
            let startMs = latestMs + 1;
            while (pageCount < maxPages) {
              const nextFromSec = Math.max(fromSec, Math.floor(startMs / 1000));
              if (nextFromSec > toSec) break;
              const batch = await this.requestFootprintTickBatch(
                symbol,
                exchange,
                nextFromSec,
                toSec,
                startMs,
                maxMsExclusive,
              );
              pageCount += 1;
              if (batch.length === 0) break;
              pages.push(batch);
              let pageLatest = batch[0].timeMs;
              for (const tick of batch) if (tick.timeMs > pageLatest) pageLatest = tick.timeMs;
              if (pageLatest >= maxMsExclusive - 1) break;
              if (pageLatest < startMs) break;
              startMs = pageLatest + 1;
            }
          }
        }
      }
      if (pageCount >= maxPages) complete = false;
    }

    const ticks = pages
      .slice()
      .reverse()
      .flat()
      .sort((a, b) => a.timeMs - b.timeMs);
    this.logger.info('Footprint tick replay complete', {
      fromSec,
      toSec,
      ticks: ticks.length,
      pages: pageCount,
      complete,
      durationMs: Date.now() - startedMs,
    });
    return { ticks, complete, pages: pageCount };
  }

  private profileTickSize(): number {
    const tickSize = this.instrumentValue?.tickSize;
    if (!tickSize || !Number.isFinite(tickSize) || tickSize <= 0) {
      throw new ProviderException('NO_INSTRUMENT', 'Instrument tick size is unavailable for volume profile', false);
    }
    return tickSize;
  }

  private mergeProfileLevels(target: Map<number, number>, levels: ValueAreaLevel[], tickSize: number): void {
    for (const level of levels) {
      if (!Number.isFinite(level.price) || level.price <= 0) continue;
      if (!Number.isFinite(level.volume) || level.volume <= 0) continue;
      const tick = priceToTicks(level.price, tickSize);
      target.set(tick, (target.get(tick) ?? 0) + level.volume);
    }
  }

  private profileMapToLevels(map: Map<number, number>, tickSize: number): ValueAreaLevel[] {
    const precision = decimalsForTickSize(tickSize);
    return [...map.keys()]
      .sort((a, b) => a - b)
      .map((tick) => ({ price: ticksToPrice(tick, tickSize, precision), volume: map.get(tick) as number }));
  }

  private makeMinuteAccumulator(timeSec: number): ProfileMinuteAccumulator {
    return {
      timeSec,
      volume: 0,
      trades: 0,
      cells: new Map(),
    };
  }

  private mergeCellPart(
    target: Map<number, FootprintPriceCell>,
    tickSize: number,
    tick: number,
    part: {
      bidVolume: number;
      askVolume: number;
      neutralVolume: number;
      bidTrades?: number;
      askTrades?: number;
      neutralTrades?: number;
      trades?: number;
    },
  ): void {
    const precision = decimalsForTickSize(tickSize);
    const existing = target.get(tick);
    if (!existing) {
      target.set(tick, {
        price: ticksToPrice(tick, tickSize, precision),
        bidVolume: part.bidVolume,
        askVolume: part.askVolume,
        neutralVolume: part.neutralVolume,
        bidTrades: part.bidTrades ?? 0,
        askTrades: part.askTrades ?? 0,
        neutralTrades: part.neutralTrades ?? 0,
        trades: part.trades ?? 0,
      });
      return;
    }
    existing.bidVolume += part.bidVolume;
    existing.askVolume += part.askVolume;
    existing.neutralVolume += part.neutralVolume;
    existing.bidTrades = (existing.bidTrades ?? 0) + (part.bidTrades ?? 0);
    existing.askTrades = (existing.askTrades ?? 0) + (part.askTrades ?? 0);
    existing.neutralTrades = (existing.neutralTrades ?? 0) + (part.neutralTrades ?? 0);
    existing.trades = (existing.trades ?? 0) + (part.trades ?? 0);
  }

  private mergeOhlc(
    acc: ProfileMinuteAccumulator,
    timeSec: number,
    open: number | undefined,
    high: number | undefined,
    low: number | undefined,
    close: number | undefined,
  ): void {
    if (open !== undefined && open > 0) {
      if (acc.firstFrameTime === undefined || timeSec < acc.firstFrameTime) {
        acc.open = open;
        acc.firstFrameTime = timeSec;
      }
    }
    if (close !== undefined && close > 0) {
      if (acc.lastFrameTime === undefined || timeSec >= acc.lastFrameTime) {
        acc.close = close;
        acc.lastFrameTime = timeSec;
      }
    }
    if (high !== undefined && high > 0) acc.high = acc.high === undefined ? high : Math.max(acc.high, high);
    if (low !== undefined && low > 0) acc.low = acc.low === undefined ? low : Math.min(acc.low, low);
  }

  private accumulatorsToBuckets(
    accumulators: Map<number, ProfileMinuteAccumulator>,
    tickSize: number,
  ): { levels: ValueAreaLevel[]; buckets: ValueAreaBucket[]; totals: Map<number, number> } {
    const precision = decimalsForTickSize(tickSize);
    const totals = new Map<number, number>();
    const buckets: ValueAreaBucket[] = [];
    for (const acc of [...accumulators.values()].sort((a, b) => a.timeSec - b.timeSec)) {
      if (acc.cells.size === 0) continue;
      const ticks = [...acc.cells.keys()].sort((a, b) => a - b);
      const cells = ticks.map((tick) => ({ ...(acc.cells.get(tick) as FootprintPriceCell) }));
      const levels: ValueAreaLevel[] = cells.map((cell) => ({
        price: cell.price,
        volume: cell.bidVolume + cell.askVolume + cell.neutralVolume,
      }));
      for (let i = 0; i < ticks.length; i += 1) {
        const tick = ticks[i];
        const level = levels[i];
        totals.set(tick, (totals.get(tick) ?? 0) + level.volume);
      }
      const minPrice = ticksToPrice(ticks[0], tickSize, precision);
      const maxPrice = ticksToPrice(ticks[ticks.length - 1], tickSize, precision);
      const open = acc.open ?? minPrice;
      const close = acc.close ?? maxPrice;
      const high = Math.max(acc.high ?? maxPrice, maxPrice);
      const low = Math.min(acc.low ?? minPrice, minPrice);
      const totalVolume = levels.reduce((sum, level) => sum + level.volume, 0);
      buckets.push({
        timeSec: acc.timeSec,
        levels,
        cells,
        open,
        high,
        low,
        close,
        volume: acc.volume > 0 ? acc.volume : totalVolume,
        trades: acc.trades,
      });
    }
    return { levels: this.profileMapToLevels(totals, tickSize), buckets, totals };
  }

  private combineBuckets(tickSize: number, ...lists: ValueAreaBucket[][]): ValueAreaBucket[] {
    const accumulators = new Map<number, ProfileMinuteAccumulator>();
    for (const list of lists) {
      for (const bucket of list) {
        if (!bucket || !Number.isFinite(bucket.timeSec) || !Array.isArray(bucket.levels)) continue;
        const timeSec = Math.floor(bucket.timeSec);
        let acc = accumulators.get(timeSec);
        if (!acc) {
          acc = this.makeMinuteAccumulator(timeSec);
          accumulators.set(timeSec, acc);
        }
        const cells: FootprintPriceCell[] =
          bucket.cells ??
          bucket.levels.map((level) => ({
            price: level.price,
            bidVolume: 0,
            askVolume: 0,
            neutralVolume: level.volume,
          }));
        for (const cell of cells) {
          if (!Number.isFinite(cell.price) || cell.price <= 0) continue;
          const tick = priceToTicks(cell.price, tickSize);
          this.mergeCellPart(acc.cells, tickSize, tick, {
            bidVolume: cell.bidVolume,
            askVolume: cell.askVolume,
            neutralVolume: cell.neutralVolume,
            bidTrades: cell.bidTrades,
            askTrades: cell.askTrades,
            neutralTrades: cell.neutralTrades,
            trades: cell.trades,
          });
        }
        this.mergeOhlc(acc, timeSec, bucket.open, bucket.high, bucket.low, bucket.close);
        if (Number.isFinite(bucket.volume) && (bucket.volume as number) > 0) acc.volume += bucket.volume as number;
        if (Number.isFinite(bucket.trades) && (bucket.trades as number) > 0) acc.trades += bucket.trades as number;
      }
    }
    return this.accumulatorsToBuckets(accumulators, tickSize).buckets;
  }

  private async loadNativeProfile(
    symbol: string,
    exchange: string,
    fromSec: number,
    nativeEndSecExclusive: number,
  ): Promise<{ levels: ValueAreaLevel[]; buckets: ValueAreaBucket[] }> {
    const tickSize = this.profileTickSize();
    const accumulators = new Map<number, ProfileMinuteAccumulator>();
    let framesInWindow = 0;
    let invalidFrames = 0;

    await this.requestStreamReplay(
      'profile',
      'RequestVolumeProfileMinuteBars',
      buildVolumeProfileRequestPayload({
        symbol,
        exchange,
        fromSec,
        // Ask one minute past the boundary and filter by open time so either
        // server-side boundary convention still includes every completed minute.
        toSec: nativeEndSecExclusive + 60,
        userMaxCount: 10000,
        resumeBars: true,
      }),
      (message) => {
        if (typeof message.marker !== 'number' || message.marker <= 0) return;
        const bar = decodeVolumeProfileMinuteBar(message, 60);
        if (!bar) {
          invalidFrames += 1;
          return;
        }
        if (bar.time < fromSec || bar.time >= nativeEndSecExclusive) return;
        framesInWindow += 1;
        if (bar.reportedVolume > 0 && bar.profileVolume <= 0) {
          invalidFrames += 1;
          return;
        }
        let acc = accumulators.get(bar.time);
        if (!acc) {
          acc = this.makeMinuteAccumulator(bar.time);
          accumulators.set(bar.time, acc);
        }
        for (const cell of bar.cells) {
          if (!Number.isFinite(cell.price) || cell.price <= 0) continue;
          const tick = priceToTicks(cell.price, tickSize);
          this.mergeCellPart(acc.cells, tickSize, tick, {
            bidVolume: cell.bidVolume,
            askVolume: cell.askVolume,
            neutralVolume: cell.neutralVolume,
            bidTrades: cell.bidTrades,
            askTrades: cell.askTrades,
            neutralTrades: cell.neutralTrades,
            trades: cell.trades,
          });
        }
        this.mergeOhlc(acc, bar.time, bar.open, bar.high, bar.low, bar.close);
        acc.volume += bar.profileVolume;
        acc.trades += bar.trades;
      },
      30000,
    );

    if (invalidFrames > 0) {
      throw new ProviderException('PROFILE_INVALID', 'Volume-profile minutes contained invalid/empty profile arrays', true);
    }
    if (framesInWindow === 0) {
      throw new ProviderException('PROFILE_NO_DATA', 'No native volume-profile minutes returned', true);
    }
    const built = this.accumulatorsToBuckets(accumulators, tickSize);
    return { levels: built.levels, buckets: built.buckets };
  }

  private async loadTickProfile(
    symbol: string,
    exchange: string,
    fromSec: number,
    toSec: number,
  ): Promise<{ levels: ValueAreaLevel[]; prints: number; buckets: ValueAreaBucket[] }> {
    const tickSize = this.profileTickSize();
    const accumulators = new Map<number, ProfileMinuteAccumulator>();
    let prints = 0;
    const minTimeMs = fromSec * 1000;
    const maxTimeMs = (toSec + 1) * 1000 - 1;

    await this.requestStreamReplay(
      'tick',
      'RequestTickBarReplay',
      buildTickBarReplayPayload({
        symbol,
        exchange,
        fromSec,
        toSec,
        resumeBars: true,
      }),
      (message) => {
        const print = decodeTickBarReplay(message);
        if (!print) return;
        if (print.timeMs < minTimeMs || print.timeMs > maxTimeMs) return;
        prints += 1;
        const timeSec = Math.floor(print.timeMs / 60_000) * 60;
        let acc = accumulators.get(timeSec);
        if (!acc) {
          acc = this.makeMinuteAccumulator(timeSec);
          accumulators.set(timeSec, acc);
        }
        const tick = priceToTicks(print.price, tickSize);
        const split = normalizeRithmicSplit(print.size, print.bidVolume, print.askVolume);
        this.mergeCellPart(acc.cells, tickSize, tick, {
          bidVolume: split.bidVolume,
          askVolume: split.askVolume,
          neutralVolume: split.neutralVolume,
          bidTrades: split.bidVolume > 0 ? 1 : 0,
          askTrades: split.askVolume > 0 ? 1 : 0,
          neutralTrades: split.neutralVolume > 0 ? 1 : 0,
          trades: 1,
        });
        this.mergeOhlc(acc, timeSec, print.price, print.price, print.price, print.price);
        acc.volume += print.size;
        acc.trades += 1;
      },
      20000,
    );

    const built = this.accumulatorsToBuckets(accumulators, tickSize);
    return { levels: built.levels, prints, buckets: built.buckets };
  }
  private requestStreamReplay(
    kind: 'tick' | 'profile',
    typeName: string,
    payload: ProtoObject,
    onData: (message: ProtoObject) => void,
    idleTimeoutMs = 20000,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const transport = this.history;
      if (!transport.isReady()) {
        reject(new ProviderException('HISTORY_NOT_READY', 'History Plant is not ready', true));
        return;
      }
      const id = transport.allocateRequestId(kind === 'tick' ? 'ticks' : 'profile');
      const collector: StreamCollector = {
        id,
        kind,
        onData,
        resolve,
        reject,
        idleTimeoutMs,
        usedResumeKeys: new Set<string>(),
        timer: setTimeout(() => undefined, 0),
      };
      this.resetStreamTimer(collector);
      this.streamCollectors.set(id, collector);
      transport.sendWithRequestId(typeName, payload, id).catch((error: unknown) => {
        this.failStreamCollector(collector, toProviderException(error, 'HISTORY_SEND_FAILED', true));
      });
    });
  }

  private resetStreamTimer(collector: StreamCollector): void {
    clearTimeout(collector.timer);
    collector.timer = setTimeout(() => {
      if (this.streamCollectors.delete(collector.id)) {
        collector.reject(
          new ProviderException(
            'HISTORY_TIMEOUT',
            `Streaming history replay timed out after ${collector.idleTimeoutMs}ms of inactivity`,
            true,
          ),
        );
      }
    }, collector.idleTimeoutMs);
  }

  private failStreamCollector(collector: StreamCollector, error: ProviderException): void {
    if (!this.streamCollectors.delete(collector.id)) return;
    clearTimeout(collector.timer);
    collector.reject(error);
  }

  private handleStreamReplayFrame(kind: 'tick' | 'profile', message: ProtoObject): void {
    let id: string | undefined;
    if (Array.isArray(message.user_msg) && message.user_msg.length > 0) {
      id = String(message.user_msg[0]);
    }
    let collector = id ? this.streamCollectors.get(id) : undefined;
    if (collector && collector.kind !== kind) collector = undefined;
    if (!collector) {
      const matches = [...this.streamCollectors.values()].filter((entry) => entry.kind === kind);
      if (matches.length === 1) {
        collector = matches[0];
        id = collector.id;
      }
    }
    if (!collector || !id) {
      this.logger.debug('Ignoring streaming history frame with no matching collector', { kind });
      return;
    }
    this.resetStreamTimer(collector);

    if (isReplayTerminalFrame(message)) {
      clearTimeout(collector.timer);
      this.streamCollectors.delete(id);
      const rp = rpCodeArray(message.rp_code);
      if (isRpSuccess(rp) || rp[0] === '7') {
        collector.resolve();
      } else {
        collector.reject(
          rpFailure(rp, kind === 'tick' ? 'Tick replay failed' : 'Volume profile replay failed', true),
        );
      }
      return;
    }

    if (isReplayTruncationNotice(message)) {
      const key = String(message.request_key);
      if (collector.usedResumeKeys.has(key)) return;
      collector.usedResumeKeys.add(key);
      void this.resumeStreamReplay(collector, key);
      return;
    }

    collector.usedResumeKeys.clear();
    try {
      collector.onData(message);
    } catch (error) {
      this.failStreamCollector(
        collector,
        toProviderException(error, 'HISTORY_DECODE_FAILED', true),
      );
    }
  }

  private async resumeStreamReplay(collector: StreamCollector, requestKey: string): Promise<void> {
    try {
      const ack = await this.history.request('RequestResumeBars', buildResumeBarsPayload(requestKey), {
        expectTemplateId: 211,
        timeoutMs: this.opts.requestTimeoutMs ?? 15000,
      });
      const rp = rpCodeArray(ack.rp_code);
      if (!isRpSuccess(rp) && rp[0] !== '7') {
        throw rpFailure(rp, 'Resume bars request rejected', true);
      }
      this.logger.debug('Requested streaming history continuation', { requestKey });
    } catch (error) {
      this.failStreamCollector(collector, toProviderException(error, 'HISTORY_RESUME_FAILED', true));
    }
  }

  private loadCa(options: RProtocolProviderOptions): Buffer | undefined {
    if (!options.caFile) {
      if (options.wsUrl.startsWith('wss://')) {
        throw new ProviderException(
          'CA_REQUIRED',
          'RITHMIC_CA_FILE is required for wss:// connections (TLS verification is never disabled)',
          false,
        );
      }
      return undefined;
    }
    try {
      return fs.readFileSync(options.caFile);
    } catch (error) {
      throw new ProviderException(
        'CA_READ_FAILED',
        `Could not read Rithmic CA file ${options.caFile}: ${error instanceof Error ? error.message : String(error)}`,
        false,
      );
    }
  }

  private handleTickerState(state: PlantState, error?: ProviderException): void {
    if (state === 'ready') {
      this.tickerError = undefined;
      if (!this.connectedAt) this.connectedAt = Date.now();
      this.everTickerReady = true;
    } else if (error) {
      this.tickerError = error;
    }
    this.recomputeStatus();
  }

  private handleHistoryState(state: PlantState, error?: ProviderException): void {
    if (state === 'ready') {
      this.historyPlantError = undefined;
    } else if (error) {
      this.historyPlantError = error;
    }
    if (state === 'auth_failed' || state === 'displaced' || state === 'stopped') {
      this.notifyHistoryWaiters();
    }
    this.recomputeStatus();
  }

  private handleTickerDown(error?: ProviderException): void {
    if (error) this.tickerError = error;
    this.tickerSubscribed = false;
    this.quoteState.reset();
    const emptyQuote: Quote = {
      symbol: this.targetSymbol ?? this.opts.symbol.toUpperCase(),
      exchange: this.targetExchange ?? this.opts.exchange.toUpperCase(),
      timeMs: Date.now(),
    };
    this.quoteValue = emptyQuote;
    this.bus.emit({ type: 'quote', quote: emptyQuote });

    if (this.bookEngine) {
      const snapshot = this.bookEngine.reset(Date.now());
      this.bookValue = snapshot;
      this.bus.emit({ type: 'book', book: snapshot });
    }
    this.resetMboState();
    if (this.mboEnabled) this.emitMboStatus('stale', 'Ticker stream disconnected');
    this.recomputeStatus();
  }

  private async handleTickerReady(): Promise<void> {
    const firstConnect = !this.instrumentValue;
    if (firstConnect) {
      await this.resolveInstrument();
    }
    if (!this.instrumentValue || !this.targetSymbol || !this.targetExchange) {
      throw new ProviderException('INSTRUMENT_UNAVAILABLE', 'Instrument resolution failed', false);
    }

    try {
      const ack = await this.ticker.request(
        'RequestMarketDataUpdate',
        buildMarketDataUpdatePayload({
          symbol: this.targetSymbol,
          exchange: this.targetExchange,
          request: REQUEST_ACTION.SUBSCRIBE,
          updateBits: ALL_MARKET_DATA_BITS,
        }),
        { expectTemplateId: 101, timeoutMs: this.opts.requestTimeoutMs ?? 15000 },
      );
      assertRpSuccess(ack.rp_code, 'Market data subscription');
      this.tickerSubscribed = true;
      this.tickerError = undefined;
      this.logger.info('Subscribed to LAST_TRADE|BBO|ORDER_BOOK', {
        symbol: this.targetSymbol,
        exchange: this.targetExchange,
      });
      this.bus.emit({ type: 'streamReady', atMs: Date.now() });
    } catch (error) {
      const pe = toProviderException(error, 'SUBSCRIPTION_FAILED', false);
      if (firstConnect) throw pe;
      this.tickerSubscribed = false;
      this.tickerError = pe;
      this.logger.warn('Market data re-subscription failed', { code: pe.code, error: pe.message });
      this.recomputeStatus();
      return;
    }

    if (!firstConnect) {
      // Reconnected: fill bars missed while the stream was down.
      this.scheduleGapBackfill();
    }

    void this.startMbo();
    void this.ensureHistoryLiveBars();
    this.recomputeStatus();
  }

  private handleHistoryReady(): void {
    this.historyPlantError = undefined;
    void this.ensureHistoryLiveBars();
    this.notifyHistoryWaiters();
    // Initial load is driven by MarketService.loadHistory(); this only fills a later reconnect gap.
    if (this.historyLoadRequested) this.scheduleGapBackfill();
    this.recomputeStatus();
  }

  private handleHistoryDown(error?: ProviderException): void {
    if (error) this.historyPlantError = error;
    this.historyLiveSubscribed = false;
    this.rejectAllCollectors(
      new ProviderException('HISTORY_DISCONNECTED', 'History Plant connection was lost', true),
    );
    this.recomputeStatus();
  }

  private async resolveInstrument(): Promise<void> {
    const requestedRoot = this.opts.symbol.trim().toUpperCase();
    const requestedExchange = this.opts.exchange.trim().toUpperCase();
    let symbol = requestedRoot;
    let exchange = requestedExchange;

    if (this.opts.symbolMode === 'front-month') {
      const response = await this.ticker.request(
        'RequestFrontMonthContract',
        buildFrontMonthPayload(requestedRoot, requestedExchange, false),
        { expectTemplateId: 114, timeoutMs: this.opts.requestTimeoutMs ?? 15000 },
      );
      assertRpSuccess(response.rp_code, 'Front-month contract request');
      const resolved = decodeFrontMonthContract(response, requestedRoot, requestedExchange);
      if (!resolved) {
        throw new ProviderException(
          'FRONT_MONTH_UNAVAILABLE',
          `Rithmic returned no front-month contract for ${requestedRoot}/${requestedExchange}`,
          false,
        );
      }
      symbol = resolved.symbol.toUpperCase();
      exchange = resolved.exchange.toUpperCase();
    }

    let ref: ReferenceData | undefined;
    try {
      const response = await this.ticker.request(
        'RequestReferenceData',
        buildReferenceDataPayload(symbol, exchange),
        { expectTemplateId: 15, timeoutMs: this.opts.requestTimeoutMs ?? 15000 },
      );
      assertRpSuccess(response.rp_code, 'Reference data request');
      ref = decodeReferenceData(response, symbol, exchange);
    } catch (error) {
      const pe = toProviderException(error, 'REFERENCE_DATA_FAILED', false);
      if (pe.code === 'TIMEOUT' || pe.retryable) throw pe;
      if (this.opts.fallbackTickSize && this.opts.fallbackTickSize > 0) {
        this.logger.warn('Reference data unavailable; using configured fallback tick size', {
          tickSize: this.opts.fallbackTickSize,
          error: pe.message,
        });
        const tickSize = this.opts.fallbackTickSize;
        const instrument: Instrument = {
          symbol,
          exchange,
          displaySymbol: symbol,
          tickSize,
          pricePrecision: decimalsForTickSize(tickSize),
          source: 'config',
        };
        this.applyInstrument(instrument);
        return;
      }
      throw pe;
    }

    const instrument = instrumentFromReference(ref, 'rprotocol');
    this.applyInstrument(instrument);
  }

  private applyInstrument(instrument: Instrument): void {
    this.instrumentValue = instrument;
    this.targetSymbol = instrument.symbol.toUpperCase();
    this.targetExchange = instrument.exchange.toUpperCase();
    this.bookEngine = new BookEngine(instrument.symbol, instrument.exchange, instrument.tickSize);
    this.bookValue = this.bookEngine.getSnapshot();
  }

  private async ensureHistoryLiveBars(): Promise<void> {
    if (this.opts.liveTimeBars === false) return;
    if (this.historyLiveSubscribed || this.historyLiveSubscribing || !this.history.isReady()) return;
    // Front-month resolution may still be in flight; handleTickerReady retries once resolved.
    if (!this.targetSymbol || !this.targetExchange) return;
    this.historyLiveSubscribing = true;
    try {
      const ack = await this.history.request(
        'RequestTimeBarUpdate',
        buildTimeBarUpdatePayload({
          symbol: this.targetSymbol,
          exchange: this.targetExchange,
          periodSec: this.opts.periodSec,
          request: REQUEST_ACTION.SUBSCRIBE,
        }),
        { expectTemplateId: 201, timeoutMs: this.opts.requestTimeoutMs ?? 15000 },
      );
      assertRpSuccess(ack.rp_code, 'Live time-bar subscription');
      this.historyLiveSubscribed = true;
      this.historyLiveError = undefined;
      this.logger.info('Subscribed to live time bars for reconciliation', { periodSec: this.opts.periodSec });
    } catch (error) {
      if (this.stopping) return;
      const pe = toProviderException(error, 'LIVE_BARS_UNAVAILABLE', true);
      this.historyLiveSubscribed = false;
      this.historyLiveError = new ProviderException(
        'LIVE_BARS_UNAVAILABLE',
        `Live bar reconciliation unavailable: ${pe.message}`,
        true,
      );
      this.logger.warn('Live time-bar subscription failed; tick aggregation remains active', {
        code: pe.code,
        error: pe.message,
      });
      this.bus.emit({ type: 'error', error: errorAt(this.historyLiveError) });
    } finally {
      this.historyLiveSubscribing = false;
    }
    this.recomputeStatus();
  }

  private handleTickerFrame(frame: DecodedFrame): void {
    this.lastMessageAt = Date.now();
    this.status = { ...this.status, lastMessageAt: this.lastMessageAt };
    const message = frame.message;
    if (!message) return;

    if (frame.templateId === 150) {
      this.handleLastTrade(message);
      return;
    }
    if (frame.templateId === 151) {
      this.handleBestBidOffer(message);
      return;
    }
    if (frame.templateId === 156) {
      this.handleOrderBook(message);
    }
    if (frame.templateId === 116) {
      this.handleMboSnapshotFrame(message);
      return;
    }
    if (frame.templateId === 160) {
      this.handleMboUpdate(message);
    }
  }

  private emitMboStatus(state: MboStatus['state'], detail?: string): void {
    const status: MboStatus = {
      state,
      ...(this.targetSymbol ? { symbol: this.targetSymbol } : {}),
      ...(this.targetExchange ? { exchange: this.targetExchange } : {}),
      ...(this.mboLastSequence ? { sequence: this.mboLastSequence } : {}),
      ordersCount: this.mboStatus.ordersCount,
      ...(detail ? { detail } : {}),
    };
    this.mboStatus = status;
    this.bus.emit({ type: 'mboStatus', status: { ...status } });
  }

  private clearMboSnapshotTimer(): void {
    if (this.mboSnapshotTimer) {
      clearTimeout(this.mboSnapshotTimer);
      this.mboSnapshotTimer = undefined;
    }
  }

  private clearMboResyncTimer(): void {
    if (this.mboResyncTimer) {
      clearTimeout(this.mboResyncTimer);
      this.mboResyncTimer = undefined;
    }
  }

  private resetMboState(): void {
    this.mboGeneration += 1;
    this.clearMboSnapshotTimer();
    this.clearMboResyncTimer();
    this.mboSubscribing = false;
    this.mboSubscribed = false;
    this.mboSyncing = false;
    this.mboSnapshotRequestId = undefined;
    this.mboSnapshotFrames = [];
    this.mboBufferedBatches = [];
    this.mboSnapshotSequence = undefined;
    this.mboLastSequence = undefined;
  }

  private resetMboSnapshotTimer(): void {
    this.clearMboSnapshotTimer();
    this.mboSnapshotTimer = setTimeout(() => {
      this.mboSnapshotTimer = undefined;
      if (!this.mboSyncing || this.stopping) return;
      this.logger.warn('Depth-by-order snapshot timed out');
      this.mboSyncing = false;
      this.mboSubscribed = false;
      this.mboSnapshotRequestId = undefined;
      this.mboSnapshotFrames = [];
      this.mboBufferedBatches = [];
      this.emitMboStatus('stale', 'Depth-by-order snapshot timed out');
      this.scheduleMboResync(3000);
    }, 30000);
    this.mboSnapshotTimer.unref?.();
  }

  private scheduleMboResync(delayMs = 3000): void {
    if (!this.mboEnabled || this.stopping || this.mboResyncTimer) return;
    this.mboResyncTimer = setTimeout(() => {
      this.mboResyncTimer = undefined;
      if (this.stopping) return;
      void this.startMbo();
    }, Math.max(100, delayMs));
    this.mboResyncTimer.unref?.();
  }

  private async startMbo(): Promise<void> {
    if (!this.mboEnabled) {
      if (this.mboStatus.state !== 'disabled') this.emitMboStatus('disabled');
      return;
    }
    if (!this.targetSymbol || !this.targetExchange || this.stopping) return;
    if (this.mboSubscribing) return;
    this.resetMboState();
    const generation = this.mboGeneration;
    this.mboSubscribing = true;
    this.emitMboStatus('connecting');
    try {
      const symbol = this.targetSymbol;
      const exchange = this.targetExchange;
      const ack = await this.ticker.request(
        'RequestDepthByOrderUpdates',
        buildDepthByOrderUpdatesPayload({
          symbol,
          exchange,
          request: REQUEST_ACTION.SUBSCRIBE,
        }),
        { expectTemplateId: 118, timeoutMs: this.opts.requestTimeoutMs ?? 15000 },
      );
      if (generation !== this.mboGeneration || this.stopping) return;
      assertRpSuccess(ack.rp_code, 'Depth-by-order subscription');
      this.mboSubscribed = true;
      this.mboSyncing = true;
      this.mboSnapshotFrames = [];
      this.mboBufferedBatches = [];
      this.mboSnapshotSequence = undefined;
      this.emitMboStatus('syncing');
      const requestId = this.ticker.allocateRequestId('dbo-snap');
      this.mboSnapshotRequestId = requestId;
      this.resetMboSnapshotTimer();
      await this.ticker.sendWithRequestId(
        'RequestDepthByOrderSnapshot',
        buildDepthByOrderSnapshotPayload({ symbol, exchange }),
        requestId,
      );
      this.logger.info('Subscribed to depth-by-order updates; snapshot requested', { symbol, exchange });
    } catch (error) {
      if (generation !== this.mboGeneration || this.stopping) return;
      const pe = toProviderException(error, 'MBO_SUBSCRIBE_FAILED', true);
      this.mboSubscribed = false;
      this.mboSyncing = false;
      this.mboSnapshotRequestId = undefined;
      this.clearMboSnapshotTimer();
      this.logger.warn('Depth-by-order subscription failed; MBO unavailable', {
        code: pe.code,
        error: pe.message,
      });
      this.emitMboStatus('unavailable', pe.message);
    } finally {
      if (generation === this.mboGeneration) this.mboSubscribing = false;
    }
  }

  private handleMboSnapshotFrame(raw: ProtoObject): void {
    if (!this.mboEnabled) return;
    const msgId =
      Array.isArray(raw.user_msg) && raw.user_msg.length > 0 ? String(raw.user_msg[0]) : undefined;
    if (this.mboSnapshotRequestId && msgId && msgId !== this.mboSnapshotRequestId) return;
    const terminal = isDepthByOrderTerminalFrame(raw);
    try {
      if (terminal) {
        this.clearMboSnapshotTimer();
        const rp = rpCodeArray(raw.rp_code);
        const decodedTerminal = decodeDepthByOrderSnapshot(raw);
        this.mboSnapshotRequestId = undefined;
        if (!isRpSuccess(rp) && rp[0] !== '7') {
          const failure = rpFailure(rp, 'Depth-by-order snapshot failed', true);
          this.mboSyncing = false;
          this.mboSubscribed = false;
          this.mboSnapshotFrames = [];
          this.mboBufferedBatches = [];
          this.logger.warn('Depth-by-order snapshot rejected; MBO unavailable', {
            code: failure.code,
            error: failure.message,
          });
          this.emitMboStatus('unavailable', failure.message);
          return;
        }
        if (!this.mboSyncing) return;
        const snapshotSequence = decodedTerminal.sequence ?? this.mboSnapshotSequence;
        let lastSequence = snapshotSequence;
        const appliedUpdates: MboOrderEvent[] = [];
        for (const batch of this.mboBufferedBatches) {
          if (batch.sequence && snapshotSequence) {
            if (compareDecimalStrings(batch.sequence, snapshotSequence) <= 0) continue;
          }
          appliedUpdates.push(...batch.updates);
          if (
            batch.sequence &&
            (!lastSequence || compareDecimalStrings(batch.sequence, lastSequence) > 0)
          ) {
            lastSequence = batch.sequence;
          }
        }
        const frames = this.mboSnapshotFrames;
        this.mboSnapshotFrames = [];
        this.mboBufferedBatches = [];
        this.mboSnapshotSequence = undefined;
        this.mboLastSequence = lastSequence;
        this.mboSyncing = false;
        const symbol = this.targetSymbol ?? decodedTerminal.symbol;
        const exchange = this.targetExchange ?? decodedTerminal.exchange;
        this.bus.emit({
          type: 'mboSnapshot',
          symbol,
          exchange,
          frames,
          ...(lastSequence ? { sequence: lastSequence } : {}),
          updates: appliedUpdates,
          timeMs: Date.now(),
        });
        this.logger.info('Depth-by-order snapshot applied', {
          levels: frames.length,
          bufferedUpdates: appliedUpdates.length,
          sequence: lastSequence ?? null,
        });
        this.emitMboStatus('synced');
        return;
      }
      if (!this.mboSyncing) return;
      const decoded = decodeDepthByOrderSnapshot(raw);
      if (decoded.sequence) this.mboSnapshotSequence = decoded.sequence;
      if (!decoded.side || decoded.price === undefined || decoded.price <= 0) return;
      this.mboSnapshotFrames.push({
        ...(decoded.sequence ? { sequence: decoded.sequence } : {}),
        side: decoded.side,
        price: decoded.price,
        orders: decoded.orders,
      });
      this.resetMboSnapshotTimer();
    } catch (error) {
      this.logger.warn('Failed to process DepthByOrder snapshot frame', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleMboUpdate(raw: ProtoObject): void {
    if (!this.mboEnabled) return;
    try {
      const decoded = decodeDepthByOrder(raw);
      if (!this.matchesTarget(decoded.symbol, decoded.exchange)) return;
      if (decoded.updates.length === 0) return;
      if (this.mboSyncing) {
        this.mboBufferedBatches.push({ sequence: decoded.sequence, updates: decoded.updates });
        return;
      }
      if (!this.mboSubscribed) return;
      if (decoded.sequence && this.mboLastSequence) {
        if (compareDecimalStrings(decoded.sequence, this.mboLastSequence) <= 0) return;
      }
      if (decoded.sequence) this.mboLastSequence = decoded.sequence;
      this.bus.emit({
        type: 'mboUpdate',
        updates: decoded.updates,
        ...(decoded.sequence ? { sequence: decoded.sequence } : {}),
        timeMs: decoded.timeMs ?? Date.now(),
      });
    } catch (error) {
      this.logger.warn('Failed to process DepthByOrder update frame', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleLastTrade(raw: ProtoObject): void {
    try {
      const decoded = decodeLastTrade(raw);
      if (!this.matchesTarget(decoded.symbol, decoded.exchange)) return;
      const applied = this.tradeState.apply(decoded.delta);
      const hasLastTradeBit = (decoded.delta.presenceBits & TRADE_PRESENCE.LAST_TRADE) !== 0;
      const snapshotSeed = Boolean(decoded.delta.isSnapshot) && hasLastTradeBit && applied.state.price !== undefined;
      if (!applied.isNewTrade && !snapshotSeed) return;
      const trade = this.buildTrade(decoded, applied, snapshotSeed);
      if (!trade) return;
      this.lastTradeValue = trade;
      this.lastTradeAt = Date.now();
      this.status = { ...this.status, lastTradeAt: this.lastTradeAt };
      this.bus.emit({ type: 'trade', trade });
    } catch (error) {
      this.logger.warn('Failed to process LastTrade frame', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private buildTrade(
    decoded: ReturnType<typeof decodeLastTrade>,
    applied: TradeStateApplyResult,
    snapshotSeed: boolean,
  ): Trade | null {
    const state = applied.state;
    if (state.price === undefined || !Number.isFinite(state.price)) return null;
    const eventTimeMs = chooseEventTimeMs(decoded.gatewayTimeMs, decoded.sourceTimeMs);
    if (eventTimeMs <= 0) {
      this.logger.warn('Skipping trade with invalid timestamp');
      return null;
    }
    const trade: Trade = {
      seq: ++this.tradeSeq,
      symbol: this.targetSymbol ?? decoded.symbol,
      exchange: this.targetExchange ?? decoded.exchange,
      price: state.price,
      size: decoded.delta.size ?? 0,
      aggressor: decoded.delta.aggressor ?? state.aggressor ?? 'unknown',
      eventTimeMs,
      gatewayTimeMs: decoded.gatewayTimeMs,
      sourceTimeMs: decoded.sourceTimeMs,
    };
    if (snapshotSeed) trade.isSnapshot = true;
    if (state.cumulativeVolume !== undefined) trade.cumulativeVolume = state.cumulativeVolume;
    if (state.netChange !== undefined) trade.netChange = state.netChange;
    if (state.percentChange !== undefined) trade.percentChange = state.percentChange;
    if (state.vwap !== undefined) trade.vwap = state.vwap;
    if (state.exchangeOrderId !== undefined) trade.exchangeOrderId = state.exchangeOrderId;
    if (state.aggressorExchangeOrderId !== undefined) {
      trade.aggressorExchangeOrderId = state.aggressorExchangeOrderId;
    }
    return trade;
  }

  private handleBestBidOffer(raw: ProtoObject): void {
    try {
      const decoded = decodeBestBidOffer(raw);
      if (!this.matchesTarget(decoded.symbol, decoded.exchange)) return;
      const delta = decoded.delta;
      if (!delta.timeMs) delta.timeMs = Date.now();
      this.quoteState.apply(delta);
      const quote = this.quoteState.toQuote(
        this.targetSymbol ?? decoded.symbol,
        this.targetExchange ?? decoded.exchange,
        Boolean(delta.isSnapshot),
      );
      this.quoteValue = quote;
      this.bus.emit({ type: 'quote', quote });
    } catch (error) {
      this.logger.warn('Failed to process BestBidOffer frame', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleOrderBook(raw: ProtoObject): void {
    if (!this.bookEngine) return;
    try {
      const decoded = decodeOrderBook(raw);
      if (!this.matchesTarget(decoded.symbol, decoded.exchange)) return;
      const message = decoded.message;
      if (!message.timeMs) message.timeMs = Date.now();
      const previousState = this.bookEngine.getState();
      const result = this.bookEngine.apply(message);
      if (result.anomalies.length > 0) {
        this.logger.warn('Order book anomaly', { anomalies: result.anomalies, state: result.snapshot.state });
      }
      this.bookValue = result.snapshot;
      const stateChanged = previousState !== result.snapshot.state;
      if (result.changed) this.bus.emit({ type: 'book', book: result.snapshot });
      if (stateChanged || result.anomalies.length > 0) this.recomputeStatus();
    } catch (error) {
      this.logger.warn('Failed to process OrderBook frame', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleHistoryFrame(frame: DecodedFrame): void {
    this.lastMessageAt = Date.now();
    this.status = { ...this.status, lastMessageAt: this.lastMessageAt };
    const message = frame.message;
    if (!message) return;

    if (frame.templateId === 203) {
      this.handleTimeBarReplayFrame(message);
      return;
    }
    if (frame.templateId === 207) {
      this.handleStreamReplayFrame('tick', message);
      return;
    }
    if (frame.templateId === 209) {
      this.handleStreamReplayFrame('profile', message);
      return;
    }
    if (frame.templateId === 250) {
      try {
        if (!this.matchesTarget(message.symbol, message.exchange)) return;
        const bar = decodeTimeBar(message, this.opts.periodSec, 'rithmic-live');
        if (!bar) return;
        this.updateWatermarkFromBars([bar]);
        this.bus.emit({ type: 'officialBar', bar });
      } catch (error) {
        this.logger.warn('Failed to process live TimeBar frame', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private handleTimeBarReplayFrame(message: ProtoObject): void {
    let id: string | undefined;
    if (Array.isArray(message.user_msg) && message.user_msg.length > 0) {
      id = String(message.user_msg[0]);
    }
    let collector = id ? this.replayCollectors.get(id) : undefined;
    if (!collector && this.replayCollectors.size === 1) {
      const entry = this.replayCollectors.entries().next().value as [string, ReplayCollector] | undefined;
      if (entry) {
        id = entry[0];
        collector = entry[1];
      }
    }
    if (!collector || !id) {
      this.logger.debug('Ignoring historical frame with no matching collector', { templateId: 203 });
      return;
    }

    collector.frames.push(message);
    if (!isReplayTerminalFrame(message)) return;

    clearTimeout(collector.timer);
    this.replayCollectors.delete(id);
    const rp = rpCodeArray(message.rp_code);
    if (isRpSuccess(rp)) {
      collector.resolve(collector.frames);
    } else {
      collector.reject(rpFailure(rp, 'Historical replay failed', true));
    }
  }

  private requestHistoryPage(page: HistoryPageRequest): Promise<ProtoObject[]> {
    return new Promise<ProtoObject[]>((resolve, reject) => {
      const transport = this.history;
      if (!transport.isReady()) {
        reject(new ProviderException('HISTORY_NOT_READY', 'History Plant is not ready', true));
        return;
      }
      const requestId = transport.allocateRequestId('hist');
      const timeoutMs = Math.max(30000, this.opts.requestTimeoutMs ?? 15000);
      const timer = setTimeout(() => {
        if (this.replayCollectors.delete(requestId)) {
          reject(new ProviderException('HISTORY_TIMEOUT', `History replay timed out after ${timeoutMs}ms`, true));
        }
      }, timeoutMs);
      this.replayCollectors.set(requestId, { frames: [], resolve, reject, timer });
      const payload = buildTimeBarReplayPayload({
        symbol: page.symbol,
        exchange: page.exchange,
        periodSec: page.periodSec,
        startIndex: page.startIndex,
        finishIndex: page.finishIndex,
        userMaxCount: page.userMaxCount,
        resumeBars: page.resumeBars,
      });
      transport.sendWithRequestId('RequestTimeBarReplay', payload, requestId).catch((error: unknown) => {
        const active = this.replayCollectors.get(requestId);
        if (active) {
          clearTimeout(active.timer);
          this.replayCollectors.delete(requestId);
          active.reject(toProviderException(error, 'HISTORY_SEND_FAILED', true));
        }
      });
    });
  }

  private rejectAllCollectors(error: ProviderException): void {
    for (const collector of this.replayCollectors.values()) {
      clearTimeout(collector.timer);
      collector.reject(error);
    }
    this.replayCollectors.clear();
    for (const collector of this.streamCollectors.values()) {
      clearTimeout(collector.timer);
      collector.reject(error);
    }
    this.streamCollectors.clear();
  }

  private updateWatermarkFromBars(bars: Bar[]): void {
    let newest = this.watermarkOfficialClose;
    for (const bar of bars) {
      const close = bar.time + this.opts.periodSec;
      if (newest === undefined || close > newest) newest = close;
    }
    this.watermarkOfficialClose = newest;
  }

  private scheduleGapBackfill(): void {
    if (!this.historyLoadRequested && !this.started) return;
    if (!this.history.isReady() || !this.targetSymbol || !this.targetExchange) return;
    if (this.gapBackfillInFlight) {
      this.gapBackfillQueued = true;
      return;
    }
    this.gapBackfillInFlight = true;
    void this.runGapBackfill();
  }

  private async runGapBackfill(): Promise<void> {
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const fallbackFrom = this.startupFromSec ?? nowSec - Math.max(1, this.opts.historyHours) * 3600;
      let fromSec = this.watermarkOfficialClose ?? fallbackFrom;
      if (fromSec > nowSec) fromSec = nowSec;
      const previousWatermark = this.watermarkOfficialClose;
      const result = await replayHistory(
        {
          symbol: this.targetSymbol as string,
          exchange: this.targetExchange as string,
          periodSec: this.opts.periodSec,
          fromSec,
          toSec: nowSec,
        },
        {
          pageLimit: this.opts.historyPageLimit ?? 10000,
          maxPages: this.opts.historyMaxPages ?? 10,
          logger: this.logger,
          requestPage: (page) => this.requestHistoryPage(page),
        },
      );

      const previous = previousWatermark;
      let newest = previous;
      for (const bar of result.bars) {
        const close = bar.time + this.opts.periodSec;
        if (previous === undefined || close > previous) {
          this.bus.emit({ type: 'officialBar', bar });
        }
        if (newest === undefined || close > newest) newest = close;
      }
      this.watermarkOfficialClose = newest;

      if (result.complete) {
        this.historyReplayError = undefined;
        this.historyAvailable = true;
      } else {
        this.historyReplayError = new ProviderException(
          'HISTORY_INCOMPLETE',
          `Gap backfill was incomplete after ${result.pages} page(s)`,
          true,
        );
        if (result.bars.length > 0) this.historyAvailable = true;
        this.bus.emit({ type: 'error', error: errorAt(this.historyReplayError) });
      }
      this.recomputeStatus();
    } catch (error) {
      if (this.stopping) return;
      const pe = toProviderException(error, 'HISTORY_GAP_BACKFILL_FAILED', true);
      this.historyReplayError = pe;
      this.logger.warn('Gap backfill failed', { code: pe.code, error: pe.message });
      this.bus.emit({ type: 'error', error: errorAt(pe) });
      this.recomputeStatus();
    } finally {
      this.gapBackfillInFlight = false;
      if (this.gapBackfillQueued && !this.stopping) {
        this.gapBackfillQueued = false;
        this.scheduleGapBackfill();
      }
    }
  }

  private waitForHistoryReady(timeoutMs: number): Promise<boolean> {
    if (this.history.isReady()) return Promise.resolve(true);
    const state = this.history.getState();
    if (state === 'auth_failed' || state === 'displaced' || state === 'stopped') {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.historyWaiters.delete(waiter);
        resolve(value);
      };
      const waiter = () => finish(this.history.isReady());
      this.historyWaiters.add(waiter);
      const timer = setTimeout(() => finish(this.history.isReady()), Math.max(1, timeoutMs));
      timer.unref?.();
    });
  }

  private notifyHistoryWaiters(): void {
    for (const waiter of [...this.historyWaiters]) waiter();
  }

  private matchesTarget(symbol: unknown, exchange: unknown): boolean {
    if (this.targetSymbol && typeof symbol === 'string' && symbol) {
      if (symbol.toUpperCase() !== this.targetSymbol.toUpperCase()) return false;
    }
    if (this.targetExchange && typeof exchange === 'string' && exchange) {
      if (exchange.toUpperCase() !== this.targetExchange.toUpperCase()) return false;
    }
    return true;
  }

  private recomputeStatus(): void {
    const tickerState = this.ticker.getState();
    const historyState = this.history.getState();
    let overall: ProviderState;

    if ((this.stopping && tickerState === 'stopped') || (this.stopped && tickerState === 'stopped')) {
      overall = 'stopped';
    } else if (tickerState === 'auth_failed') {
      overall = 'auth_failed';
    } else if (tickerState === 'displaced') {
      overall = 'displaced';
    } else if (tickerState !== 'ready') {
      if (tickerState === 'stopped') overall = 'stopped';
      else if (this.everTickerReady) overall = 'reconnecting';
      else if (tickerState === 'authenticating') overall = 'authenticating';
      else overall = 'connecting';
    } else if (this.phase !== 'live') {
      overall = 'backfilling';
    } else {
      const bookState = this.bookEngine?.getState();
      const historyBad =
        this.historyAvailable === false ||
        historyState === 'reconnecting' ||
        historyState === 'auth_failed' ||
        historyState === 'displaced' ||
        historyState === 'stopped' ||
        Boolean(this.historyReplayError) ||
        Boolean(this.historyLiveError) ||
        Boolean(this.tickerError);
      const bookBad = bookState === 'stale' || bookState === 'unavailable';
      overall = historyBad || bookBad ? 'degraded' : 'live';
    }

    const detailParts: string[] = [];
    if (overall === 'reconnecting') detailParts.push(this.tickerError?.message ?? 'Ticker Plant reconnecting');
    if (overall === 'auth_failed' && this.tickerError) detailParts.push(this.tickerError.message);
    if (overall === 'displaced' && this.tickerError) detailParts.push(this.tickerError.message);
    if (overall === 'connecting' || overall === 'authenticating' || overall === 'backfilling') {
      detailParts.push('Connecting and loading market data');
    }
    if (historyState === 'reconnecting') detailParts.push('History Plant reconnecting â€” live ticks continue');
    if (historyState === 'auth_failed' || historyState === 'displaced' || historyState === 'stopped') {
      if (!this.stopping && this.historyPlantError) detailParts.push(`History Plant: ${this.historyPlantError.message}`);
    }
    if (this.historyReplayError) detailParts.push(this.historyReplayError.message);
    if (this.historyLiveError) detailParts.push(this.historyLiveError.message);
    if (tickerState === 'ready') {
      const bookState = this.bookEngine?.getState();
      if (bookState === 'unavailable') detailParts.push('Order book unavailable');
      else if (bookState === 'stale') detailParts.push('Order book stale â€” resyncing');
      if (this.historyAvailable === false && !this.historyReplayError && historyState !== 'reconnecting') {
        detailParts.push('History unavailable â€” showing live ticks only');
      }
    }
    if (overall === 'degraded' && this.tickerError) detailParts.push(this.tickerError.message);

    let chosenError: ProviderException | undefined;
    if (overall === 'auth_failed' || overall === 'displaced' || overall === 'reconnecting') {
      chosenError = this.tickerError ?? this.historyPlantError;
    } else if (overall === 'degraded') {
      chosenError =
        this.tickerError ?? this.historyReplayError ?? this.historyPlantError ?? this.historyLiveError;
    }

    const next: ProviderStatus = {
      provider: 'rprotocol',
      state: overall,
      plants: { ticker: tickerState, history: historyState },
      historyAvailable: this.historyAvailable,
    };
    const detail = [...new Set(detailParts.filter(Boolean))].join('; ');
    if (detail) next.detail = detail;
    if (chosenError) next.error = errorAt(chosenError);
    if (this.lastMessageAt) next.lastMessageAt = this.lastMessageAt;
    if (this.lastTradeAt) next.lastTradeAt = this.lastTradeAt;
    if (this.connectedAt) next.connectedAt = this.connectedAt;
    const bookState = this.bookEngine?.getState();
    if (bookState) next.bookState = bookState;

    const changed = JSON.stringify(next) !== JSON.stringify(this.status);
    this.status = next;
    if (changed) {
      this.bus.emit({ type: 'status', status: { ...next, plants: { ...next.plants } } });
    }
  }
}
