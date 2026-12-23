import type { Logger } from '../logging.js';
import {
  getMarketSessionContext,
  listProfileSessionsBetween,
  previousRthBefore,
  studyRthSessionForContext,
  type MarketSessionContext,
  type SessionWindow,
} from '../domain/valueArea.js';
import type {
  Bar,
  FootprintClassificationSource,
  FootprintMinute,
  Instrument,
  MboActivityBucket,
  ProviderStatus,
  RotationFootprintBar,
  RotationMode,
  Trade,
  ValueAreaBucket,
  ValueAreaLevel,
  ValueAreaSource,
} from '../domain/types.js';
import type { RotationFormationInput } from '../domain/footprint.js';
import {
  HEATMAP_BUCKET_MS,
  HEATMAP_MAX_HISTORY_PAGE_MS,
  aggregateHeatmapBuckets,
  normalizeHeatmapTargetMs,
  type HeatmapBucket,
  type HeatmapSource,
} from '../domain/heatmap.js';
import { MarketState } from '../domain/marketState.js';
import { RotationFootprintService, type FootprintBarsResult, type FootprintStatus } from './rotationFootprint.js';
import { HeatmapDiskStore, type HeatmapStoreInfo } from './heatmapStore.js';
import {
  ProviderException,
  type MarketDataProvider,
  type ProviderEvent,
  type VolumeProfileRequest,
  type VolumeProfileSlice,
} from '../providers/provider.js';

export type ServiceEvent =
  | { type: 'bar'; bar: Bar }
  | { type: 'state' }
  | { type: 'instrument'; instrument: Instrument }
  | { type: 'status'; status: ProviderStatus }
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'minute'; minute: FootprintMinute }
  | { type: 'minutesReset' }
  | { type: 'mbo' }
  | { type: 'mboActivity'; buckets: MboActivityBucket[] }
  | { type: 'heatmapBucket'; bucket: HeatmapBucket }
  | { type: 'heatmapReset' }
  | {
      type: 'footprintBars';
      rotationTicks: number;
      rotationMode: RotationMode;
      minLegTicks: number;
      retracePct: number;
      source: FootprintClassificationSource;
      bars: RotationFootprintBar[];
      removedSeqs: number[];
    }
  | { type: 'footprintReset' };

export type ServiceListener = (event: ServiceEvent) => void;

export interface HeatmapPersistenceOptions {
  rootDir: string;
  retentionHours?: number;
  maxBytes?: number;
}

export interface MarketServiceOptions {
  historyHours: number;
  periodSec: number;
  logger: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  heatmapPersistence?: HeatmapPersistenceOptions;
}

export interface HeatmapCoverage {
  fromMs?: number;
  toMs?: number;
  bucketCount: number;
  memoryFromMs?: number;
  memoryToMs?: number;
  retainedFromMs?: number;
  retainedToMs?: number;
}

export interface HeatmapBucketsResult {
  buckets: HeatmapBucket[];
  coverage: HeatmapCoverage;
  source?: HeatmapSource;
  bucketMs: number;
  historyMs: number;
  hasMore: boolean;
  persistence: HeatmapStoreInfo;
  mbo: ReturnType<MarketState['getMboStatus']>;
  instrument?: { symbol: string; exchange: string; tickSize: number; pricePrecision: number };
  serverTime: number;
}

interface CurrentProfileSeed {
  session: SessionWindow;
  levels: ValueAreaLevel[];
  buckets: ValueAreaBucket[];
  complete: boolean;
  source: ValueAreaSource;
  coverageStartMs?: number;
  /** True when provider history actually returned a slice covering coveredThroughSec. */
  seeded: boolean;
  /** Inclusive last second covered by the historical seed, or null if no seed. */
  coveredThroughSec: number | null;
  cutoffSec: number;
}

interface CompletedProfileSeed {
  session: SessionWindow;
  levels: ValueAreaLevel[];
  buckets: ValueAreaBucket[];
  complete: boolean;
  source: ValueAreaSource;
  seeded: boolean;
}

interface ProfileSeeds {
  current: CurrentProfileSeed | null;
  completed: CompletedProfileSeed[];
  previousSessionKey: string | null;
}

type LoadVolumeProfile = (request: VolumeProfileRequest) => Promise<VolumeProfileSlice>;

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MarketService {
  private readonly listeners = new Set<ServiceListener>();
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private initializing = false;
  private buffer: ProviderEvent[] | null = null;
  private started = false;
  private stopping = false;
  private profileBuffer: Trade[] | null = null;
  private profileRefreshToken = 0;
  private profileBoundaryTimer?: NodeJS.Timeout;
  private heatmapTimer?: NodeJS.Timeout;
  private heatmapNamespaceKey = '';
  private readonly heatmapStore?: HeatmapDiskStore;
  private readonly unsubscribeProvider: () => void;
  readonly rotationFootprint: RotationFootprintService;

  constructor(
    private readonly provider: MarketDataProvider,
    readonly state: MarketState,
    private readonly options: MarketServiceOptions,
  ) {
    this.logger = options.logger.child('market');
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? sleepDefault;
    this.rotationFootprint = new RotationFootprintService(provider, {
      historyHours: options.historyHours,
      logger: this.logger,
      getInstrument: () => this.state.instrument,
      now: this.now,
      sleep: this.sleep,
      onEvent: (event) => {
        if (event.type === 'bars') {
          this.emit({
            type: 'footprintBars',
            rotationTicks: event.rotationTicks,
            rotationMode: event.rotationMode,
            minLegTicks: event.minLegTicks,
            retracePct: event.retracePct,
            source: event.source,
            bars: event.bars,
            removedSeqs: event.removedSeqs,
          });
        } else if (event.type === 'reset') {
          this.emit({ type: 'footprintReset' });
        }
      },
    });
    if (options.heatmapPersistence) {
      this.heatmapStore = new HeatmapDiskStore({
        ...options.heatmapPersistence,
        logger: this.logger,
      });
    }
    this.unsubscribeProvider = provider.on((event) => this.handleProviderEvent(event));
  }

  async getFootprintBars(
    rotationTicks: number,
    source: FootprintClassificationSource,
    maxSessions = 1,
    formation?: RotationFormationInput | null,
  ): Promise<FootprintBarsResult> {
    return this.rotationFootprint.getBars(rotationTicks, source, maxSessions, formation);
  }

  getFootprintStatus(
    rotationTicks: number,
    source: FootprintClassificationSource,
    formation?: RotationFormationInput | null,
  ): FootprintStatus {
    return this.rotationFootprint.getStatus(rotationTicks, source, formation);
  }

  on(listener: ServiceListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private configureHeatmapInstrument(instrument: Instrument): void {
    const key = `${instrument.symbol}/${instrument.exchange}`;
    if (key === this.heatmapNamespaceKey) return;
    const hadPrevious = this.heatmapNamespaceKey !== '';
    this.heatmapNamespaceKey = key;
    try {
      this.heatmapStore?.setNamespace(instrument.symbol, instrument.exchange);
    } catch (error) {
      this.logger.warn('Unable to configure heatmap history namespace', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (hadPrevious) this.emit({ type: 'heatmapReset' });
  }

  private startHeatmapTimer(): void {
    if (this.heatmapTimer) return;
    this.heatmapTimer = setInterval(() => {
      try {
        this.flushHeatmap();
      } catch (error) {
        this.logger.warn('Heatmap bucket flush failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }, HEATMAP_BUCKET_MS);
    this.heatmapTimer.unref?.();
  }

  /** Finalize due heatmap buckets, persist them and notify subscribers. */
  flushHeatmap(nowMs: number = this.now()): HeatmapBucket[] {
    const buckets = this.state.advanceHeatmap(nowMs);
    for (const bucket of buckets) {
      try {
        this.heatmapStore?.append(bucket);
      } catch (error) {
        this.logger.debug('Heatmap history append failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.emit({ type: 'heatmapBucket', bucket });
    }
    return buckets;
  }

  private heatmapStoreInfo(): HeatmapStoreInfo {
    return (
      this.heatmapStore?.getInfo() ?? {
        enabled: false,
        namespace: this.heatmapNamespaceKey,
        segmentCount: 0,
        totalBytes: 0,
        retentionHours: 0,
        maxBytes: 0,
      }
    );
  }

  private buildHeatmapResult(
    fromMs: number,
    toMs: number,
    targetMs: number,
    historyMs: number,
  ): HeatmapBucketsResult {
    const persistence = this.heatmapStoreInfo();
    const disk = this.heatmapStore?.loadRange(fromMs, toMs) ?? [];
    const memory = this.state.getHeatmapBuckets(fromMs, toMs);
    const memoryCoverage = this.state.getHeatmapMemoryCoverage();
    const byTime = new Map<number, HeatmapBucket>();
    for (const bucket of disk) byTime.set(bucket.timeMs, bucket);
    for (const bucket of memory) byTime.set(bucket.timeMs, bucket);
    const raw = [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
    const last = raw[raw.length - 1];
    const first = raw[0];
    const coverage: HeatmapCoverage = {
      bucketCount: raw.length,
      ...(first ? { fromMs: first.timeMs } : {}),
      ...(last ? { toMs: last.timeMs + (last.durationMs || HEATMAP_BUCKET_MS) } : {}),
      ...(memoryCoverage.fromMs !== undefined ? { memoryFromMs: memoryCoverage.fromMs } : {}),
      ...(memoryCoverage.toMs !== undefined ? { memoryToMs: memoryCoverage.toMs } : {}),
      ...(persistence.retainedFromMs !== undefined ? { retainedFromMs: persistence.retainedFromMs } : {}),
      ...(persistence.retainedToMs !== undefined ? { retainedToMs: persistence.retainedToMs } : {}),
    };
    const buckets = aggregateHeatmapBuckets(raw, targetMs);
    const instrument = this.state.instrument;
    const hasMore =
      (persistence.enabled && persistence.retainedFromMs !== undefined && persistence.retainedFromMs < fromMs - 1) ||
      (memoryCoverage.fromMs !== undefined && memoryCoverage.fromMs < fromMs - 1);
    return {
      buckets,
      coverage,
      ...(last ? { source: last.source } : {}),
      bucketMs: targetMs,
      historyMs,
      hasMore,
      persistence,
      mbo: this.state.getMboStatus(),
      ...(instrument
        ? {
            instrument: {
              symbol: instrument.symbol,
              exchange: instrument.exchange,
              tickSize: instrument.tickSize,
              pricePrecision: instrument.pricePrecision,
            },
          }
        : {}),
      serverTime: this.now(),
    };
  }

  /** Recent heatmap snapshot (1-second columns by default) for initial chart paint. */
  getHeatmapSnapshot(historyMs: number = 15 * 60 * 1000, nowMs: number = this.now()): HeatmapBucketsResult {
    const requested = Number(historyMs);
    const clamped =
      Number.isFinite(requested) && requested > 0
        ? Math.max(60_000, Math.min(30 * 60_000, Math.floor(requested)))
        : 15 * 60_000;
    return this.buildHeatmapResult(nowMs - clamped, nowMs + 1, 1000, clamped);
  }

  /**
   * Older history page before `beforeMs`. Pages can span up to two hours so a
   * zoomed-out viewport can be filled with adaptive-resolution columns
   * (1 s for short pages, 5 s/15 s for wide pages) in one request.
   */
  getHeatmapHistory(
    beforeMs: number,
    limitMs: number = 15 * 60 * 1000,
    targetMs: number = 1000,
  ): HeatmapBucketsResult {
    const requestedTo = Number(beforeMs);
    const toMs = Number.isFinite(requestedTo) && requestedTo > 0 ? Math.floor(requestedTo) : this.now();
    const requestedLimit = Number(limitMs);
    const limit =
      Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.max(60_000, Math.min(HEATMAP_MAX_HISTORY_PAGE_MS, Math.floor(requestedLimit)))
        : 15 * 60_000;
    const target = normalizeHeatmapTargetMs(targetMs, 1000);
    // Skip recorded gaps (overnight/weekend breaks) so a page request returns
    // actual columns when older history exists. The search is bounded by the
    // configured retention (and a hard page cap) so an explicit history request
    // cannot scan an unbounded archive.
    const info = this.heatmapStoreInfo();
    const retentionMs = info.enabled ? info.retentionHours * 60 * 60 * 1000 : 15 * 60 * 1000;
    const maxPages = Math.max(1, Math.min(400, Math.ceil(retentionMs / limit) + 1));
    let cursor = toMs;
    let result = this.buildHeatmapResult(cursor - limit, cursor, target, limit);
    for (let page = 0; page < maxPages && result.buckets.length === 0 && result.hasMore; page += 1) {
      cursor -= limit;
      result = this.buildHeatmapResult(cursor - limit, cursor, target, limit);
    }
    if (result.buckets.length === 0) result.hasMore = false;
    return result;
  }

  getHeatmapRange(
    fromMs: number,
    toMs: number,
    targetMs: number = 1000,
  ): HeatmapBucketsResult {
    const from = Number.isFinite(Number(fromMs)) ? Math.max(0, Math.floor(Number(fromMs))) : 0;
    const to = Number.isFinite(Number(toMs)) && Number(toMs) > from ? Math.floor(Number(toMs)) : this.now() + 1;
    const target = normalizeHeatmapTargetMs(targetMs, 1000);
    return this.buildHeatmapResult(from, to, target, to - from);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.initializing = true;
    this.buffer = [];
    this.logger.info('Starting market service', { provider: this.provider.kind });

    try {
      const instrument = await this.provider.start();
      // The Ticker Plant subscription was acknowledged before start() resolved.
      // History covers through this whole second; live trades after it take over.
      const streamCutoffSec = Math.floor(this.now() / 1000);
      if (!this.state.instrument) {
        this.state.setInstrument(instrument);
        this.configureHeatmapInstrument(instrument);
        this.emit({ type: 'instrument', instrument });
      }
      this.startHeatmapTimer();

      const nowMs = this.now();
      const nowSec = Math.floor(nowMs / 1000);
      const fromSec = nowSec - Math.max(1, this.options.historyHours) * 3600;

      const historyPromise = this.provider.loadHistory({
        symbol: instrument.symbol,
        exchange: instrument.exchange,
        periodSec: this.options.periodSec,
        fromSec,
        toSec: nowSec,
      });
      const seedsPromise = this.buildProfileSeeds(instrument, streamCutoffSec, nowMs);

      const [history, seeds] = await Promise.all([historyPromise, seedsPromise]);

      const appliedHistory = this.state.loadHistoryBars(history.bars);
      for (const bar of appliedHistory) this.emit({ type: 'bar', bar });
      this.logger.info('Historical bars loaded', {
        bars: appliedHistory.length,
        complete: history.complete,
        pages: history.pages,
      });

      this.applyProfileSeeds(seeds);
      this.logger.info('Value area profiles seeded', {
        active: seeds.current
          ? {
              kind: seeds.current.session.kind,
              date: seeds.current.session.sessionDate,
              levels: seeds.current.levels.length,
              complete: seeds.current.complete,
              source: seeds.current.source,
              cutoffSec: seeds.current.cutoffSec,
            }
          : null,
        completedSessions: seeds.completed.filter((seed) => seed.seeded).length,
        previousSessionKey: seeds.previousSessionKey,
      });
      this.scheduleProfileBoundary();

      const buffered = this.buffer ?? [];
      this.buffer = null;
      this.initializing = false;
      for (const event of buffered) this.applyStartupEvent(event, seeds.current);
      this.emit({ type: 'state' });
      this.emit({ type: 'ready' });
      this.logger.info('Market service ready', { bars: this.state.getBars().length });
    } catch (error) {
      this.initializing = false;
      this.buffer = null;
      this.profileBuffer = null;
      const pe =
        error instanceof ProviderException
          ? error
          : new ProviderException(
              'MARKET_START_FAILED',
              error instanceof Error ? error.message : String(error),
              false,
            );
      this.logger.error('Market service failed to start', { code: pe.code, error: pe.message });
      if (this.heatmapTimer) {
        clearInterval(this.heatmapTimer);
        this.heatmapTimer = undefined;
      }
      this.emit({ type: 'error', message: pe.message });
      throw pe;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.profileRefreshToken += 1;
    if (this.profileBoundaryTimer) {
      clearTimeout(this.profileBoundaryTimer);
      this.profileBoundaryTimer = undefined;
    }
    this.profileBuffer = null;
    if (this.heatmapTimer) {
      clearInterval(this.heatmapTimer);
      this.heatmapTimer = undefined;
    }
    try {
      this.flushHeatmap();
    } catch {
      // A final flush must never block shutdown.
    }
    this.unsubscribeProvider();
    await this.provider.stop();
    try {
      this.heatmapStore?.close();
    } catch {
      // Best-effort history finalization.
    }
  }

  private handleProviderEvent(event: ProviderEvent): void {
    if (event.type === 'status') {
      this.state.setStatus(event.status);
      this.emit({ type: 'status', status: event.status });
      this.emit({ type: 'state' });
      return;
    }
    if (event.type === 'instrument') {
      this.state.setInstrument(event.instrument);
      this.configureHeatmapInstrument(event.instrument);
      this.emit({ type: 'instrument', instrument: event.instrument });
      return;
    }
    if (event.type === 'error') {
      this.logger.warn('Provider error', { code: event.error.code, error: event.error.message });
      return;
    }
    if (event.type === 'streamReady') {
      if (!this.initializing && !this.stopping) {
        this.rotationFootprint.handleStreamReady();
        this.startProfileRefresh(event.atMs);
      }
      return;
    }
    if (event.type === 'mboStatus' || event.type === 'mboSnapshot' || event.type === 'mboUpdate') {
      if (this.initializing && this.buffer) {
        this.buffer.push(event);
        return;
      }
      this.applyLiveEvent(event);
      return;
    }
    if (this.initializing && this.buffer) {
      this.buffer.push(event);
      return;
    }
    this.applyLiveEvent(event);
  }

  private applyStartupEvent(event: ProviderEvent, seed: CurrentProfileSeed | null): void {
    if (event.type !== 'trade') {
      this.applyLiveEvent(event);
      return;
    }
    const trade = event.trade;
    const bar = this.state.applyTrade(trade);
    if (!trade.isSnapshot && this.shouldApplyBufferedProfileTrade(trade, seed)) {
      const minute = this.state.addProfileTrade(trade);
      if (minute) this.emit({ type: 'minute', minute });
    }
    if (!trade.isSnapshot) {
      const activity = this.state.takeMboActivityBuckets();
      if (activity.length > 0) this.emit({ type: 'mboActivity', buckets: activity });
      if (this.state.getMboStatus().state === 'synced') this.emit({ type: 'mbo' });
    }
    this.emit({ type: 'state' });
    if (bar) this.emit({ type: 'bar', bar });
  }

  private shouldApplyBufferedProfileTrade(trade: Trade, seed: CurrentProfileSeed | null): boolean {
    if (trade.isSnapshot) return false;
    if (!seed) return true; // Between sessions at seed time; let the engine clock decide.
    if (trade.eventTimeMs < seed.session.sessionStartMs || trade.eventTimeMs >= seed.session.sessionEndMs) {
      return false;
    }
    if (seed.seeded && seed.coveredThroughSec !== null) {
      return Math.floor(trade.eventTimeMs / 1000) > seed.coveredThroughSec;
    }
    return true;
  }

  private applyLiveEvent(event: ProviderEvent): void {
    if (event.type === 'trade') {
      const trade = event.trade;
      const bar = this.state.applyTrade(trade);
      if (!trade.isSnapshot) {
        if (this.profileBuffer) {
          this.profileBuffer.push(trade);
        } else {
          const minute = this.state.addProfileTrade(trade);
          if (minute) this.emit({ type: 'minute', minute });
        }
        this.rotationFootprint.applyTrade(trade);
        const activity = this.state.takeMboActivityBuckets();
        if (activity.length > 0) this.emit({ type: 'mboActivity', buckets: activity });
        if (this.state.getMboStatus().state === 'synced') this.emit({ type: 'mbo' });
      }
      this.emit({ type: 'state' });
      if (bar) this.emit({ type: 'bar', bar });
      return;
    }
    if (event.type === 'quote') {
      this.state.applyQuote(event.quote);
      this.emit({ type: 'state' });
      return;
    }
    if (event.type === 'book') {
      this.state.applyBook(event.book);
      this.emit({ type: 'state' });
      return;
    }
    if (event.type === 'officialBar') {
      const bar = this.state.applyOfficialBar(event.bar);
      if (bar) {
        this.emit({ type: 'bar', bar });
        this.emit({ type: 'state' });
      }
      return;
    }
    if (event.type === 'mboStatus') {
      this.state.setMboStatus(event.status);
      this.emit({ type: 'state' });
      this.emit({ type: 'mbo' });
      return;
    }
    if (event.type === 'mboSnapshot') {
      this.state.loadMboSnapshot({
        symbol: event.symbol,
        exchange: event.exchange,
        frames: event.frames,
        sequence: event.sequence,
        updates: event.updates,
        timeMs: event.timeMs,
      });
      const activity = this.state.takeMboActivityBuckets();
      if (activity.length > 0) this.emit({ type: 'mboActivity', buckets: activity });
      this.emit({ type: 'state' });
      this.emit({ type: 'mbo' });
      return;
    }
    if (event.type === 'mboUpdate') {
      const changed = this.state.applyMboUpdates(event.updates, event.sequence, event.timeMs);
      const activity = this.state.takeMboActivityBuckets();
      if (activity.length > 0) this.emit({ type: 'mboActivity', buckets: activity });
      if (changed > 0) this.emit({ type: 'mbo' });
    }
  }

  private completedWindowsFor(
    context: MarketSessionContext,
    referenceNowMs: number,
  ): SessionWindow[] {
    const nowSec = Math.floor(referenceNowMs / 1000);
    const historyFromMs =
      (nowSec - Math.max(1, this.options.historyHours) * 3600) * 1000;
    const byKey = new Map<string, SessionWindow>();
    if (context.previous) byKey.set(context.previous.sessionKey, context.previous);
    // The conditional-probability study always needs the previous RTH day,
    // including Mondays/after weekends when it falls outside HISTORY_HOURS.
    const studyRth = studyRthSessionForContext(context);
    const previousRth = studyRth ? previousRthBefore(studyRth) : null;
    if (previousRth && previousRth.sessionEndMs <= referenceNowMs) {
      byKey.set(previousRth.sessionKey, previousRth);
    }
    for (const session of listProfileSessionsBetween(historyFromMs, referenceNowMs)) {
      if (context.active && session.sessionKey === context.active.sessionKey) continue;
      if (session.sessionEndMs > referenceNowMs) continue;
      if (session.sessionEndMs <= historyFromMs) continue;
      byKey.set(session.sessionKey, session);
    }
    return [...byKey.values()].sort((a, b) => a.sessionStartMs - b.sessionStartMs);
  }

  private async buildProfileSeeds(
    instrument: Instrument,
    cutoffSec: number,
    referenceNowMs: number,
  ): Promise<ProfileSeeds> {
    const context = getMarketSessionContext(referenceNowMs);
    const active = context.active;
    const previousSessionKey = context.previous?.sessionKey ?? null;
    const load = this.provider.loadVolumeProfile
      ? this.provider.loadVolumeProfile.bind(this.provider)
      : undefined;
    const symbol = instrument.symbol;
    const exchange = instrument.exchange;

    if (!load) {
      return {
        current: active ? this.unavailableCurrentSeed(active, Math.floor(cutoffSec)) : null,
        completed: [],
        previousSessionKey,
      };
    }

    if (!active) {
      const windows = this.completedWindowsFor(context, referenceNowMs);
      const completed = await Promise.all(
        windows.map((session) => this.loadCompletedSeed(load, symbol, exchange, session)),
      );
      return { current: null, completed, previousSessionKey };
    }

    const targetCutoffSec = Math.max(
      Math.floor(active.sessionStartMs / 1000),
      Math.floor(cutoffSec),
    );
    await this.waitForSecondToClose(targetCutoffSec);
    if (this.stopping) {
      return {
        current: this.unavailableCurrentSeed(active, targetCutoffSec),
        completed: [],
        previousSessionKey,
      };
    }

    const afterWait = this.now();
    const currentContext = getMarketSessionContext(afterWait);
    if (!currentContext.active || currentContext.active.sessionKey !== active.sessionKey) {
      // Session boundary crossed while waiting for the cutoff second.
      return this.buildProfileSeeds(instrument, Math.floor(afterWait / 1000), afterWait);
    }

    const activeSession = currentContext.active;
    const windows = this.completedWindowsFor(currentContext, afterWait);
    const [current, ...completed] = await Promise.all([
      this.loadCurrentSeed(load, symbol, exchange, activeSession, targetCutoffSec),
      ...windows.map((session) => this.loadCompletedSeed(load, symbol, exchange, session)),
    ]);
    return {
      current,
      completed,
      previousSessionKey: currentContext.previous?.sessionKey ?? null,
    };
  }

  private async loadCurrentSeed(
    load: LoadVolumeProfile,
    symbol: string,
    exchange: string,
    session: SessionWindow,
    cutoffSec: number,
  ): Promise<CurrentProfileSeed> {
    const fromSec = Math.floor(session.sessionStartMs / 1000);
    try {
      const slice = await load({ symbol, exchange, fromSec, toSec: cutoffSec, mode: 'native-first' });
      return {
        session,
        levels: slice.levels,
        buckets: slice.buckets ?? [],
        complete: slice.complete,
        source: slice.source,
        coverageStartMs: slice.complete ? session.sessionStartMs : slice.coverageStartMs,
        seeded: true,
        coveredThroughSec: cutoffSec,
        cutoffSec,
      };
    } catch (error) {
      const pe =
        error instanceof ProviderException
          ? error
          : new ProviderException(
              'PROFILE_SEED_FAILED',
              error instanceof Error ? error.message : String(error),
              true,
            );
      this.logger.warn('Value area profile seed failed; continuing with live-only profile', {
        code: pe.code,
        error: pe.message,
        sessionKind: session.kind,
        sessionDate: session.sessionDate,
      });
      return this.unavailableCurrentSeed(session, cutoffSec);
    }
  }

  private async loadCompletedSeed(
    load: LoadVolumeProfile,
    symbol: string,
    exchange: string,
    session: SessionWindow,
  ): Promise<CompletedProfileSeed> {
    const fromSec = Math.floor(session.sessionStartMs / 1000);
    const toSec = Math.floor(session.sessionEndMs / 1000) - 1;
    if (toSec < fromSec) {
      return {
        session,
        levels: [],
        buckets: [],
        complete: false,
        source: 'live',
        seeded: false,
      };
    }
    try {
      const slice = await load({ symbol, exchange, fromSec, toSec, mode: 'native-first' });
      return {
        session,
        levels: slice.levels,
        buckets: slice.buckets ?? [],
        complete: slice.complete,
        source: slice.source,
        seeded: true,
      };
    } catch (error) {
      const pe =
        error instanceof ProviderException
          ? error
          : new ProviderException(
              'COMPLETED_PROFILE_SEED_FAILED',
              error instanceof Error ? error.message : String(error),
              true,
            );
      this.logger.warn('Completed session value area seed failed', {
        code: pe.code,
        error: pe.message,
        sessionKind: session.kind,
        sessionDate: session.sessionDate,
      });
      return {
        session,
        levels: [],
        buckets: [],
        complete: false,
        source: 'live',
        seeded: false,
      };
    }
  }

  private unavailableCurrentSeed(session: SessionWindow, cutoffSec: number): CurrentProfileSeed {
    return {
      session,
      levels: [],
      buckets: [],
      complete: false,
      source: 'live',
      seeded: false,
      coveredThroughSec: null,
      cutoffSec,
    };
  }

  private async waitForSecondToClose(second: number): Promise<void> {
    const targetMs = (second + 1) * 1000 + 25;
    const delay = targetMs - this.now();
    if (delay > 0) await this.sleep(delay);
  }

  private applyProfileSeeds(seeds: ProfileSeeds): void {
    const nowMs = this.now();
    this.state.advanceProfileClock(nowMs);
    for (const seed of seeds.completed) {
      if (!seed.seeded) continue;
      this.state.seedCompletedSession({
        levels: seed.levels,
        buckets: seed.buckets,
        session: seed.session,
        complete: seed.complete,
        source: seed.source,
        nowMs,
        previous: seed.session.sessionKey === seeds.previousSessionKey,
      });
    }
    if (seeds.current) {
      this.state.seedValueArea({
        levels: seeds.current.levels,
        buckets: seeds.current.buckets,
        complete: seeds.current.complete,
        source: seeds.current.source,
        coverageStartMs: seeds.current.coverageStartMs,
        session: seeds.current.session,
        nowMs,
      });
    }
    this.emit({ type: 'minutesReset' });
  }

  private startProfileRefresh(_atMs: number): void {
    if (!this.state.instrument) return;
    const instrument = this.state.instrument;
    const token = ++this.profileRefreshToken;
    this.profileBuffer = [];
    this.logger.info('Rebuilding value area profiles after stream ready');

    void (async () => {
      try {
        let seeds: ProfileSeeds | null = null;
        let referenceNowMs = this.now();
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (token !== this.profileRefreshToken || this.stopping) return;
          const cutoffSec = Math.floor(referenceNowMs / 1000);
          seeds = await this.buildProfileSeeds(instrument, cutoffSec, referenceNowMs);
          if (token !== this.profileRefreshToken || this.stopping) return;
          const completionNow = this.now();
          const completionContext = getMarketSessionContext(completionNow);
          const seededKey = seeds.current?.session.sessionKey ?? null;
          const currentKey = completionContext.active?.sessionKey ?? null;
          if (seededKey === currentKey) break;
          referenceNowMs = completionNow;
          seeds = null;
        }
        if (!seeds) {
          this.profileBuffer = null;
          const changed = this.state.advanceProfileClock(this.now());
          this.scheduleProfileBoundary();
          if (changed) this.emit({ type: 'state' });
          return;
        }

        const completionNow = this.now();
        this.state.advanceProfileClock(completionNow);
        const buffered = this.profileBuffer ?? [];
        this.profileBuffer = null;

        for (const seed of seeds.completed) {
          if (!seed.seeded) continue;
          this.state.seedCompletedSession({
            levels: seed.levels,
            buckets: seed.buckets,
            session: seed.session,
            complete: seed.complete,
            source: seed.source,
            nowMs: completionNow,
            previous: seed.session.sessionKey === seeds.previousSessionKey,
          });
        }
        if (seeds.current) {
          this.state.seedValueArea({
            levels: seeds.current.levels,
            buckets: seeds.current.buckets,
            complete: seeds.current.complete,
            source: seeds.current.source,
            coverageStartMs: seeds.current.coverageStartMs,
            session: seeds.current.session,
            nowMs: completionNow,
          });
          for (const trade of buffered) {
            if (this.shouldApplyBufferedProfileTrade(trade, seeds.current)) {
              this.state.addProfileTrade(trade);
            }
          }
        }
        this.scheduleProfileBoundary();
        this.emit({ type: 'state' });
        this.emit({ type: 'minutesReset' });
      } catch (error) {
        if (token !== this.profileRefreshToken || this.stopping) return;
        this.logger.warn('Value area profile rebuild failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        this.profileBuffer = null;
        const changed = this.state.advanceProfileClock(this.now());
        this.scheduleProfileBoundary();
        if (changed) this.emit({ type: 'state' });
      }
    })();
  }

  private scheduleProfileBoundary(): void {
    if (this.profileBoundaryTimer) {
      clearTimeout(this.profileBoundaryTimer);
      this.profileBoundaryTimer = undefined;
    }
    if (this.stopping || !this.state.profile) return;
    const nowMs = this.now();
    const boundary = this.state.getNextProfileBoundaryMs();
    if (boundary === undefined) return;
    const delay = boundary - nowMs + 25;
    if (!Number.isFinite(delay)) return;
    const timer = setTimeout(() => {
      this.profileBoundaryTimer = undefined;
      if (this.stopping) return;
      const changed = this.state.advanceProfileClock(this.now());
      if (changed) {
        this.emit({ type: 'state' });
        this.emit({ type: 'minutesReset' });
      }
      this.scheduleProfileBoundary();
    }, Math.max(10, Math.min(delay, 2_147_000_000)));
    timer.unref?.();
    this.profileBoundaryTimer = timer;
  }

  private emit(event: ServiceEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.logger.warn('Market service listener failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

