import type { Logger } from '../logging.js';
import {
  RotationBarEngine,
  DEFAULT_ROTATION_TICKS,
  MIN_ROTATION_TICKS,
  MAX_ROTATION_TICKS,
  resolveRotationFormation,
  type RotationFormation,
  type RotationFormationInput,
} from '../domain/footprint.js';
import { listProfileSessionsBetween } from '../domain/valueArea.js';
import type {
  FootprintClassificationSource,
  FootprintTick,
  Instrument,
  RotationFootprintBar,
  RotationMode,
  Trade,
} from '../domain/types.js';
import type {
  FootprintTicksRequest,
  FootprintTicksResult,
  MarketDataProvider,
} from '../providers/provider.js';

export type FootprintTrackerState = 'idle' | 'loading' | 'ready' | 'partial' | 'live-only' | 'error';

export interface FootprintStatus {
  state: FootprintTrackerState;
  historySupported: boolean;
  rotationTicks: number;
  rotationMode: RotationMode;
  minLegTicks: number;
  retracePct: number;
  source: FootprintClassificationSource;
  coverageFromSec?: number;
  coverageToSec?: number;
  tickCount: number;
  barCount: number;
  sessionsRequested?: number;
  loadMs?: number;
  retrying?: boolean;
  detail?: string;
  updatedAt: number;
}

export interface FootprintBarsResult {
  rotationTicks: number;
  rotationMode: RotationMode;
  minLegTicks: number;
  retracePct: number;
  source: FootprintClassificationSource;
  bars: RotationFootprintBar[];
  status: FootprintStatus;
}

export type FootprintTrackerEvent =
  | {
      type: 'bars';
      rotationTicks: number;
      rotationMode: RotationMode;
      minLegTicks: number;
      retracePct: number;
      source: FootprintClassificationSource;
      bars: RotationFootprintBar[];
      removedSeqs: number[];
    }
  | { type: 'reset' };

export interface RotationFootprintServiceOptions {
  historyHours: number;
  logger: Logger;
  getInstrument: () => Instrument | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  retryBaseMs?: number;
  onEvent?: (event: FootprintTrackerEvent) => void;
}

const WARMUP_LOOKBACK_SEC = 900;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tradeToTick(trade: Trade): FootprintTick {
  return {
    timeMs: trade.eventTimeMs,
    price: trade.price,
    size: trade.size,
    bidVolume: 0,
    askVolume: 0,
    aggressor: trade.aggressor,
  };
}

function validateRotationTicks(value: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < MIN_ROTATION_TICKS || n > MAX_ROTATION_TICKS) {
    throw new Error(`rotationTicks must be an integer between ${MIN_ROTATION_TICKS} and ${MAX_ROTATION_TICKS}`);
  }
  return n;
}

function normalizeSource(value: unknown): FootprintClassificationSource {
  return value === 'rithmic' ? 'rithmic' : 'rotation';
}

/**
 * Owns the historical tick tape and live price-rotation bar engines.
 * History is loaded lazily on the first Footprint request and cached in
 * memory so changing rotationTicks rebuilds bars without another replay.
 */
export class RotationFootprintService {
  private readonly logger: Logger;
  private readonly historyHours: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly getInstrument: () => Instrument | undefined;
  private readonly retryBaseMs: number;
  private onEvent?: (event: FootprintTrackerEvent) => void;

  private tapeLoaded = false;
  private everRequested = false;
  private historySupported: boolean | null = null;
  private loadingPromise: Promise<void> | null = null;
  private buffering = false;
  private bufferedTrades: Trade[] = [];
  private tapeTicks: FootprintTick[] = [];
  private liveTicks: FootprintTick[] = [];
  private recordFromMs = Number.NEGATIVE_INFINITY;
  private coverageFromSec?: number;
  private coverageToSec?: number;
  private complete = true;
  private errorDetail?: string;
  private loadMs?: number;
  private lastRequestedSessions = 1;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryAttempt = 0;
  private readonly engines = new Map<string, RotationBarEngine>();

  constructor(
    private readonly provider: MarketDataProvider,
    options: RotationFootprintServiceOptions,
  ) {
    this.logger = options.logger.child('footprint');
    this.historyHours = options.historyHours;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.getInstrument = options.getInstrument;
    this.retryBaseMs = Math.max(1, options.retryBaseMs ?? 3000);
    this.onEvent = options.onEvent;
  }

  setOnEvent(listener: (event: FootprintTrackerEvent) => void): void {
    this.onEvent = listener;
  }

  isActive(): boolean {
    return this.everRequested;
  }

  async getBars(
    rotationTicksRaw: number = DEFAULT_ROTATION_TICKS,
    sourceRaw: unknown = 'rotation',
    maxSessionsRaw: number = 1,
    formationRaw?: RotationFormationInput | null,
  ): Promise<FootprintBarsResult> {
    const rotationTicks = validateRotationTicks(rotationTicksRaw);
    const source = normalizeSource(sourceRaw);
    const formation = resolveRotationFormation(rotationTicks, formationRaw);
    const maxSessions = Math.max(1, Math.min(10, Math.floor(Number(maxSessionsRaw) || 1)));
    this.everRequested = true;
    this.lastRequestedSessions = maxSessions;
    await this.ensureLoaded(maxSessions);
    const engine = this.getEngine(rotationTicks, source, formation);
    return {
      rotationTicks,
      rotationMode: formation.rotationMode,
      minLegTicks: formation.minLegTicks,
      retracePct: formation.retracePct,
      source,
      bars: engine.getBars(),
      status: this.getStatus(rotationTicks, source, formation),
    };
  }

  getStatus(
    rotationTicksRaw: number = DEFAULT_ROTATION_TICKS,
    sourceRaw: unknown = 'rotation',
    formationRaw?: RotationFormationInput | null,
  ): FootprintStatus {
    const rotationTicks = validateRotationTicks(rotationTicksRaw);
    const source = normalizeSource(sourceRaw);
    const formation = resolveRotationFormation(rotationTicks, formationRaw);
    const key = this.engineKey(rotationTicks, source, formation);
    const engine = this.engines.get(key);
    let state: FootprintTrackerState;
    if (this.loadingPromise && !this.tapeLoaded) state = 'loading';
    else if (this.errorDetail) state = 'error';
    else if (this.historySupported === false) state = 'live-only';
    else if (!this.complete) state = 'partial';
    else if (!this.tapeLoaded) state = this.everRequested ? 'loading' : 'idle';
    else state = 'ready';
    return {
      state,
      historySupported: this.historySupported !== false,
      rotationTicks,
      rotationMode: formation.rotationMode,
      minLegTicks: formation.minLegTicks,
      retracePct: formation.retracePct,
      source,
      ...(this.coverageFromSec !== undefined ? { coverageFromSec: this.coverageFromSec } : {}),
      ...(this.coverageToSec !== undefined ? { coverageToSec: this.coverageToSec } : {}),
      tickCount: this.tapeTicks.length + this.liveTicks.length,
      barCount: engine ? engine.getBars().length : 0,
      sessionsRequested: this.lastRequestedSessions,
      ...(this.loadMs !== undefined ? { loadMs: this.loadMs } : {}),
      ...(this.retryTimer ? { retrying: true } : {}),
      ...(this.errorDetail ? { detail: this.errorDetail } : {}),
      updatedAt: this.now(),
    };
  }

  /** Feed one live trade. Snapshot seeds must never be passed here. */
  applyTrade(trade: Trade): void {
    if (!trade || trade.isSnapshot) return;
    if (!Number.isFinite(trade.price) || trade.price <= 0) return;
    if (!Number.isFinite(trade.size) || trade.size <= 0) return;
    if (!Number.isFinite(trade.eventTimeMs) || trade.eventTimeMs <= 0) return;

    if (this.buffering) {
      this.bufferedTrades.push(trade);
      return;
    }
    if (!this.tapeLoaded) return;
    const tick = tradeToTick(trade);
    this.liveTicks.push(tick);
    this.feedEngines(tick);
  }

  /** Called when the ticker stream becomes ready again after a reconnect. */
  handleStreamReady(): void {
    if (!this.everRequested) return;
    this.logger.info('Rebuilding rotation footprint after stream ready');
    this.clearRetry();
    this.loadingPromise = null;
    this.errorDetail = undefined;
    this.resetTape();
    this.buffering = true;
    this.bufferedTrades = [];
    this.emit({ type: 'reset' });
    void this.ensureLoaded(this.lastRequestedSessions).catch((error: unknown) => {
      this.logger.warn('Rotation footprint rebuild failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private engineKey(
    rotationTicks: number,
    source: FootprintClassificationSource,
    formation: RotationFormation,
  ): string {
    return `${source}:${rotationTicks}:${formation.rotationMode}:${formation.minLegTicks}:${formation.retracePct}`;
  }

  private desiredRange(maxSessions: number): { fromSec: number; toSec: number } {
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    // Replay only completed seconds immediately; no waiting for the current
    // second to close. Live trades during replay are buffered and applied
    // only from the boundary after replayEndSec.
    const replayEndSec = Math.max(1, nowSec - 1);
    const historyStartSec = Math.max(1, replayEndSec - Math.max(0.01, this.historyHours) * 3600);
    const sessions = listProfileSessionsBetween(historyStartSec * 1000, nowMs);
    let loadFromSec = Math.floor(historyStartSec);
    if (sessions.length > 0) {
      const selected = sessions.slice(-Math.max(1, maxSessions));
      const earliestSessionStartSec = Math.floor(selected[0].sessionStartMs / 1000);
      loadFromSec = Math.max(loadFromSec, earliestSessionStartSec);
    }
    loadFromSec = Math.min(loadFromSec, replayEndSec);
    return { fromSec: Math.max(1, loadFromSec), toSec: replayEndSec };
  }

  private coversRange(fromSec: number): boolean {
    if (this.historySupported === false) return true;
    if (!this.tapeLoaded) return false;
    if (this.errorDetail) return true;
    if (this.coverageFromSec === undefined) return true;
    return this.coverageFromSec <= fromSec + 1;
  }

  private async ensureLoaded(maxSessions: number): Promise<void> {
    for (;;) {
      const existing = this.loadingPromise;
      if (existing) {
        await existing;
        continue;
      }
      if (this.historySupported === false) return;
      const range = this.desiredRange(maxSessions);
      if (this.coversRange(range.fromSec)) return;
      this.loadingPromise = this.loadTape(maxSessions, range).finally(() => {
        this.loadingPromise = null;
      });
      await this.loadingPromise;
      return;
    }
  }

  private resetTape(): void {
    this.tapeLoaded = false;
    this.tapeTicks = [];
    this.liveTicks = [];
    this.engines.clear();
    this.recordFromMs = Number.NEGATIVE_INFINITY;
    this.coverageFromSec = undefined;
    this.coverageToSec = undefined;
    this.loadMs = undefined;
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.retryAttempt = 0;
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.historySupported === false) return;
    const delayMs = Math.min(30000, this.retryBaseMs * 2 ** Math.min(this.retryAttempt, 3));
    this.retryAttempt += 1;
    this.logger.info('Scheduling rotation footprint history retry', { delayMs, attempt: this.retryAttempt });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.retryHistory();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private async retryHistory(): Promise<void> {
    if (!this.everRequested || this.loadingPromise) {
      this.scheduleRetry();
      return;
    }
    const maxSessions = this.lastRequestedSessions;
    const range = this.desiredRange(maxSessions);
    this.errorDetail = undefined;
    this.loadingPromise = this.loadTape(maxSessions, range).finally(() => {
      this.loadingPromise = null;
    });
    try {
      await this.loadingPromise;
      if (this.errorDetail) this.scheduleRetry();
    } catch {
      this.scheduleRetry();
    }
  }

  private async loadTape(
    maxSessions: number,
    range: { fromSec: number; toSec: number },
  ): Promise<void> {
    const instrument = this.getInstrument();
    if (!instrument || !Number.isFinite(instrument.tickSize) || instrument.tickSize <= 0) {
      this.resetTape();
      this.historySupported = false;
      this.tapeLoaded = true;
      this.errorDetail = 'Instrument is unavailable for rotation footprint';
      this.buffering = false;
      this.flushBufferedTrades(true);
      return;
    }
    const loader: ((request: FootprintTicksRequest) => Promise<FootprintTicksResult>) | undefined =
      this.provider.loadFootprintTicks
        ? this.provider.loadFootprintTicks.bind(this.provider)
        : undefined;
    const hadTape = this.tapeLoaded || this.engines.size > 0;
    this.buffering = true;
    this.bufferedTrades = [];
    if (!loader) {
      this.resetTape();
      this.historySupported = false;
      this.complete = true;
      this.errorDetail = undefined;
      this.tapeLoaded = true;
      this.recordFromMs = Number.NEGATIVE_INFINITY;
      this.buffering = false;
      if (hadTape) this.emit({ type: 'reset' });
      this.flushBufferedTrades(true);
      return;
    }
    this.historySupported = true;
    if (hadTape) {
      this.resetTape();
      this.emit({ type: 'reset' });
    }
    const requestFromSec = Math.max(1, range.fromSec - WARMUP_LOOKBACK_SEC);
    const startedRealMs = Date.now();

    try {
      const result = await loader({
        symbol: instrument.symbol,
        exchange: instrument.exchange,
        fromSec: requestFromSec,
        toSec: range.toSec,
      });
      const maxMs = (range.toSec + 1) * 1000 - 1;
      const minMs = requestFromSec * 1000;
      this.tapeTicks = result.ticks.filter(
        (tick) =>
          tick &&
          Number.isFinite(tick.timeMs) &&
          tick.timeMs >= minMs &&
          tick.timeMs <= maxMs &&
          Number.isFinite(tick.price) &&
          tick.price > 0 &&
          Number.isFinite(tick.size) &&
          tick.size > 0,
      );
      this.recordFromMs = range.fromSec * 1000;
      this.coverageFromSec = range.fromSec;
      this.coverageToSec = range.toSec;
      this.complete = result.complete;
      this.errorDetail = undefined;
      this.clearRetry();
      this.loadMs = Date.now() - startedRealMs;
      this.tapeLoaded = true;
      this.buffering = false;
      this.logger.info('Rotation footprint tape loaded', {
        sessions: maxSessions,
        fromSec: range.fromSec,
        toSec: range.toSec,
        ticks: this.tapeTicks.length,
        loadMs: this.loadMs,
        complete: result.complete,
      });
      this.flushBufferedTrades();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('Rotation footprint history replay failed; continuing with live prints only', {
        error: message,
        fromSec: range.fromSec,
        toSec: range.toSec,
        replayMs: Date.now() - startedRealMs,
      });
      this.errorDetail = message;
      this.complete = false;
      this.loadMs = Date.now() - startedRealMs;
      this.tapeTicks = [];
      this.recordFromMs = Number.NEGATIVE_INFINITY;
      this.coverageFromSec = undefined;
      this.coverageToSec = range.toSec;
      this.tapeLoaded = true;
      this.buffering = false;
      this.flushBufferedTrades();
      this.scheduleRetry();
    }
  }

  private flushBufferedTrades(applyAll = false): void {
    const buffered = this.bufferedTrades;
    this.bufferedTrades = [];
    const cutoffBoundary =
      applyAll || this.coverageToSec === undefined ? Number.NEGATIVE_INFINITY : (this.coverageToSec + 1) * 1000;
    for (const trade of buffered) {
      if (!trade || trade.isSnapshot) continue;
      if (trade.eventTimeMs < cutoffBoundary) continue;
      const tick = tradeToTick(trade);
      this.liveTicks.push(tick);
      this.feedEngines(tick);
    }
  }

  private getEngine(
    rotationTicks: number,
    source: FootprintClassificationSource,
    formation: RotationFormation,
  ): RotationBarEngine {
    const key = this.engineKey(rotationTicks, source, formation);
    let engine = this.engines.get(key);
    if (engine) return engine;
    const instrument = this.getInstrument();
    if (!instrument) throw new Error('Instrument is unavailable');
    engine = new RotationBarEngine({
      tickSize: instrument.tickSize,
      rotationTicks,
      rotationMode: formation.rotationMode,
      minLegTicks: formation.minLegTicks,
      retracePct: formation.retracePct,
      source,
      recordFromMs: this.recordFromMs,
    });
    for (const tick of this.tapeTicks) engine.applyTick(tick);
    for (const tick of this.liveTicks) engine.applyTick(tick);
    this.engines.set(key, engine);
    return engine;
  }

  private feedEngines(tick: FootprintTick): void {
    for (const engine of this.engines.values()) {
      const delta = engine.applyTick(tick);
      if (!delta || (delta.bars.length === 0 && delta.removedSeqs.length === 0)) continue;
      this.emit({
        type: 'bars',
        rotationTicks: engine.getRotationTicks(),
        rotationMode: engine.getRotationMode(),
        minLegTicks: engine.getMinLegTicks(),
        retracePct: engine.getRetracePct(),
        source: engine.getSource(),
        bars: delta.bars,
        removedSeqs: delta.removedSeqs,
      });
    }
  }

  private emit(event: FootprintTrackerEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // Ignore listener failures.
    }
  }
}
