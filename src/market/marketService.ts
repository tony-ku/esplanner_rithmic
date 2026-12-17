import type { Logger } from '../logging.js';
import { getRthSession, type RthSessionInfo } from '../domain/valueArea.js';
import type {
  Bar,
  Instrument,
  ProviderStatus,
  Trade,
  ValueAreaBucket,
  ValueAreaLevel,
  ValueAreaSource,
} from '../domain/types.js';
import { MarketState } from '../domain/marketState.js';
import {
  ProviderException,
  type MarketDataProvider,
  type ProviderEvent,
} from '../providers/provider.js';

export type ServiceEvent =
  | { type: 'bar'; bar: Bar }
  | { type: 'state' }
  | { type: 'instrument'; instrument: Instrument }
  | { type: 'status'; status: ProviderStatus }
  | { type: 'ready' }
  | { type: 'error'; message: string };

export type ServiceListener = (event: ServiceEvent) => void;

export interface MarketServiceOptions {
  historyHours: number;
  periodSec: number;
  logger: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface ProfileSeedResult {
  session: RthSessionInfo;
  levels: ValueAreaLevel[];
  buckets: ValueAreaBucket[];
  complete: boolean;
  source: ValueAreaSource;
  coverageStartMs?: number;
  /** True when provider history actually returned a slice covering coveredThroughSec. */
  seeded: boolean;
  /** Inclusive last second covered by the historical seed, or null if no seed. */
  coveredThroughSec: number | null;
  /** Cutoff second used for live handoff while accumulating, or null for frozen sessions. */
  cutoffSec: number | null;
}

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
  private readonly unsubscribeProvider: () => void;

  constructor(
    private readonly provider: MarketDataProvider,
    readonly state: MarketState,
    private readonly options: MarketServiceOptions,
  ) {
    this.logger = options.logger.child('market');
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? sleepDefault;
    this.unsubscribeProvider = provider.on((event) => this.handleProviderEvent(event));
  }

  on(listener: ServiceListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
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
        this.emit({ type: 'instrument', instrument });
      }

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
      const seedPromise = this.buildProfileSeed(instrument, streamCutoffSec, nowMs);

      const [history, seed] = await Promise.all([historyPromise, seedPromise]);

      const appliedHistory = this.state.loadHistoryBars(history.bars);
      for (const bar of appliedHistory) this.emit({ type: 'bar', bar });
      this.logger.info('Historical bars loaded', {
        bars: appliedHistory.length,
        complete: history.complete,
        pages: history.pages,
      });

      this.applyProfileSeed(seed);
      this.logger.info('Value area profile seeded', {
        sessionDate: seed.session.sessionDate,
        phase: seed.session.phase,
        levels: seed.levels.length,
        complete: seed.complete,
        source: seed.source,
        cutoffSec: seed.cutoffSec,
      });
      this.scheduleProfileBoundary();

      const buffered = this.buffer ?? [];
      this.buffer = null;
      this.initializing = false;
      for (const event of buffered) this.applyStartupEvent(event, seed);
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
    this.unsubscribeProvider();
    await this.provider.stop();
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
      this.emit({ type: 'instrument', instrument: event.instrument });
      return;
    }
    if (event.type === 'error') {
      this.logger.warn('Provider error', { code: event.error.code, error: event.error.message });
      return;
    }
    if (event.type === 'streamReady') {
      if (!this.initializing && !this.stopping) this.startProfileRefresh(event.atMs);
      return;
    }
    if (this.initializing && this.buffer) {
      this.buffer.push(event);
      return;
    }
    this.applyLiveEvent(event);
  }

  private applyStartupEvent(event: ProviderEvent, seed: ProfileSeedResult): void {
    if (event.type !== 'trade') {
      this.applyLiveEvent(event);
      return;
    }
    const trade = event.trade;
    const bar = this.state.applyTrade(trade);
    if (!trade.isSnapshot && this.shouldApplyBufferedProfileTrade(trade, seed)) {
      this.state.addProfileTrade(trade);
    }
    this.emit({ type: 'state' });
    if (bar) this.emit({ type: 'bar', bar });
  }

  private shouldApplyBufferedProfileTrade(trade: Trade, seed: ProfileSeedResult): boolean {
    if (trade.isSnapshot) return false;
    if (seed.session.phase !== 'accumulating') return false;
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
        if (this.profileBuffer) this.profileBuffer.push(trade);
        else this.state.addProfileTrade(trade);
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
    }
  }

  private async buildProfileSeed(
    instrument: Instrument,
    cutoffSec: number,
    referenceNowMs: number,
  ): Promise<ProfileSeedResult> {
    const session = getRthSession(referenceNowMs);
    if (!this.provider.loadVolumeProfile) {
      return this.unavailableSeed(session);
    }
    const load = this.provider.loadVolumeProfile.bind(this.provider);
    const symbol = instrument.symbol;
    const exchange = instrument.exchange;

    if (session.phase === 'frozen') {
      const fromSec = Math.floor(session.sessionStartMs / 1000);
      const toSec = Math.floor(session.sessionEndMs / 1000) - 1;
      if (toSec < fromSec) return this.unavailableSeed(session);
      try {
        const slice = await load({ symbol, exchange, fromSec, toSec, mode: 'native-first' });
        return {
          session,
          levels: slice.levels,
          buckets: slice.buckets ?? [],
          complete: slice.complete,
          source: slice.source,
          coverageStartMs: slice.complete ? session.sessionStartMs : slice.coverageStartMs,
          seeded: true,
          coveredThroughSec: toSec,
          cutoffSec: null,
        };
      } catch (error) {
        const pe = error instanceof ProviderException ? error : new ProviderException('PROFILE_SEED_FAILED', error instanceof Error ? error.message : String(error), true);
        this.logger.warn('Value area profile seed failed for frozen session', { code: pe.code, error: pe.message });
        return this.unavailableSeed(session);
      }
    }

    const fromSec = Math.ceil(session.sessionStartMs / 1000);
    const targetCutoffSec = Math.max(fromSec, Math.floor(cutoffSec));
    await this.waitForSecondToClose(targetCutoffSec);
    if (this.stopping) return this.unavailableSeed(session);

    const afterWait = this.now();
    const currentSession = getRthSession(afterWait);
    if (currentSession.sessionDate !== session.sessionDate || currentSession.phase !== 'accumulating') {
      // Crossed a session boundary while waiting for the cutoff second.
      return this.buildProfileSeed(instrument, Math.floor(afterWait / 1000), afterWait);
    }

    if (!this.provider.loadVolumeProfile) return this.unavailableSeed(currentSession);
    try {
      const slice = await load({
        symbol,
        exchange,
        fromSec,
        toSec: targetCutoffSec,
        mode: 'native-first',
      });
      return {
        session: currentSession,
        levels: slice.levels,
        buckets: slice.buckets ?? [],
        complete: slice.complete,
        source: slice.source,
        coverageStartMs: slice.complete ? currentSession.sessionStartMs : slice.coverageStartMs,
        seeded: true,
        coveredThroughSec: targetCutoffSec,
        cutoffSec: targetCutoffSec,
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
      });
      return this.unavailableSeed(currentSession, targetCutoffSec);
    }
  }

  private async waitForSecondToClose(second: number): Promise<void> {
    const targetMs = (second + 1) * 1000 + 25;
    const delay = targetMs - this.now();
    if (delay > 0) await this.sleep(delay);
  }

  private unavailableSeed(session: RthSessionInfo, cutoffSec: number | null = null): ProfileSeedResult {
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

  private applyProfileSeed(seed: ProfileSeedResult): void {
    if (!this.state.profile) return;
    this.state.seedValueArea({
      levels: seed.levels,
      buckets: seed.buckets,
      complete: seed.complete,
      source: seed.source,
      coverageStartMs: seed.coverageStartMs,
      session: seed.session,
      nowMs: this.now(),
    });
  }

  private startProfileRefresh(atMs: number): void {
    if (!this.provider.loadVolumeProfile || !this.state.instrument) return;
    const nowMs = this.now();
    const session = getRthSession(nowMs);
    if (session.phase !== 'accumulating') {
      const changed = this.state.advanceProfileClock(nowMs);
      this.profileBuffer = null;
      this.profileRefreshToken += 1;
      if (changed) this.emit({ type: 'state' });
      this.scheduleProfileBoundary();
      return;
    }

    const instrument = this.state.instrument;
    const token = ++this.profileRefreshToken;
    const cutoffSec = Math.floor(atMs / 1000);
    const referenceNowMs = atMs;
    this.profileBuffer = [];
    this.logger.info('Rebuilding value area profile after reconnect', {
      sessionDate: session.sessionDate,
      cutoffSec,
    });

    void (async () => {
      const seed = await this.buildProfileSeed(instrument, cutoffSec, referenceNowMs);
      if (token !== this.profileRefreshToken || this.stopping) return;

      const completionNow = this.now();
      const currentSession = getRthSession(completionNow);
      const buffered = this.profileBuffer ?? [];
      this.profileBuffer = null;

      if (currentSession.sessionDate === seed.session.sessionDate && currentSession.phase === 'accumulating') {
        const alignedSeed: ProfileSeedResult = { ...seed, session: currentSession };
        this.applyProfileSeed(alignedSeed);
        for (const trade of buffered) {
          if (this.shouldApplyBufferedProfileTrade(trade, alignedSeed)) {
            this.state.addProfileTrade(trade);
          }
        }
      } else {
        // Session boundary crossed during rebuild.
        const changed = this.state.advanceProfileClock(completionNow);
        if (currentSession.phase === 'accumulating' && changed) {
          this.state.seedValueArea({
            levels: [],
            complete: false,
            source: 'live',
            session: currentSession,
            nowMs: completionNow,
          });
          for (const trade of buffered) {
            if (!trade.isSnapshot) this.state.addProfileTrade(trade);
          }
        }
      }
      this.scheduleProfileBoundary();
      this.emit({ type: 'state' });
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
      if (changed) this.emit({ type: 'state' });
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
