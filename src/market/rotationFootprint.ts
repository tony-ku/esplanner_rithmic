import type { Logger } from '../logging.js';
import { RotationBarEngine, DEFAULT_ROTATION_TICKS, MIN_ROTATION_TICKS, MAX_ROTATION_TICKS } from '../domain/footprint.js';
import { listProfileSessionsBetween } from '../domain/valueArea.js';
import type {
  FootprintClassificationSource,
  FootprintTick,
  Instrument,
  RotationFootprintBar,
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
  source: FootprintClassificationSource;
  coverageFromSec?: number;
  coverageToSec?: number;
  tickCount: number;
  barCount: number;
  detail?: string;
  updatedAt: number;
}

export interface FootprintBarsResult {
  rotationTicks: number;
  source: FootprintClassificationSource;
  bars: RotationFootprintBar[];
  status: FootprintStatus;
}

export type FootprintTrackerEvent =
  | {
      type: 'bars';
      rotationTicks: number;
      source: FootprintClassificationSource;
      bars: RotationFootprintBar[];
    }
  | { type: 'reset' };

export interface RotationFootprintServiceOptions {
  historyHours: number;
  logger: Logger;
  getInstrument: () => Instrument | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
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
  ): Promise<FootprintBarsResult> {
    const rotationTicks = validateRotationTicks(rotationTicksRaw);
    const source = normalizeSource(sourceRaw);
    this.everRequested = true;
    await this.ensureLoaded();
    const engine = this.getEngine(rotationTicks, source);
    return {
      rotationTicks,
      source,
      bars: engine.getBars(),
      status: this.getStatus(rotationTicks, source),
    };
  }

  getStatus(
    rotationTicksRaw: number = DEFAULT_ROTATION_TICKS,
    sourceRaw: unknown = 'rotation',
  ): FootprintStatus {
    const rotationTicks = validateRotationTicks(rotationTicksRaw);
    const source = normalizeSource(sourceRaw);
    const key = this.engineKey(rotationTicks, source);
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
      source,
      ...(this.coverageFromSec !== undefined ? { coverageFromSec: this.coverageFromSec } : {}),
      ...(this.coverageToSec !== undefined ? { coverageToSec: this.coverageToSec } : {}),
      tickCount: this.tapeTicks.length + this.liveTicks.length,
      barCount: engine ? engine.getBars().length : 0,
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
    this.tapeLoaded = false;
    this.loadingPromise = null;
    this.errorDetail = undefined;
    this.tapeTicks = [];
    this.liveTicks = [];
    this.engines.clear();
    this.buffering = true;
    this.bufferedTrades = [];
    this.emit({ type: 'reset' });
    void this.ensureLoaded().catch((error: unknown) => {
      this.logger.warn('Rotation footprint rebuild failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private engineKey(rotationTicks: number, source: FootprintClassificationSource): string {
    return `${source}:${rotationTicks}`;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.tapeLoaded) return;
    if (this.loadingPromise) return this.loadingPromise;
    this.loadingPromise = this.loadTape().finally(() => {
      this.loadingPromise = null;
    });
    return this.loadingPromise;
  }

  private async loadTape(): Promise<void> {
    const instrument = this.getInstrument();
    if (!instrument || !Number.isFinite(instrument.tickSize) || instrument.tickSize <= 0) {
      this.historySupported = false;
      this.tapeLoaded = true;
      this.errorDetail = 'Instrument is unavailable for rotation footprint';
      this.buffering = false;
      this.flushBufferedTrades();
      return;
    }
    this.buffering = true;
    this.bufferedTrades = [];
    const loader: ((request: FootprintTicksRequest) => Promise<FootprintTicksResult>) | undefined =
      this.provider.loadFootprintTicks
        ? this.provider.loadFootprintTicks.bind(this.provider)
        : undefined;
    if (!loader) {
      this.historySupported = false;
      this.complete = true;
      this.tapeLoaded = true;
      this.recordFromMs = Number.NEGATIVE_INFINITY;
      this.buffering = false;
      this.flushBufferedTrades(true);
      return;
    }
    this.historySupported = true;

    const nowMs = this.now();
    const cutoffSec = Math.floor(nowMs / 1000);
    const historyStartSec = Math.max(1, cutoffSec - Math.max(0.01, this.historyHours) * 3600);
    const sessions = listProfileSessionsBetween(historyStartSec * 1000, nowMs);
    const earliestSessionStartSec =
      sessions.length > 0 ? Math.floor(sessions[0].sessionStartMs / 1000) : Math.floor(historyStartSec);
    const loadFromSec = Math.max(1, Math.floor(historyStartSec), Math.min(earliestSessionStartSec, cutoffSec));
    const requestFromSec = Math.max(1, loadFromSec - WARMUP_LOOKBACK_SEC);

    try {
      // Wait for the cutoff second to close while buffering live trades so
      // replay and live data never overlap or leave a gap.
      const targetMs = (cutoffSec + 1) * 1000 + 25;
      const delay = targetMs - this.now();
      if (delay > 0) await this.sleep(delay);

      const result = await loader({
        symbol: instrument.symbol,
        exchange: instrument.exchange,
        fromSec: requestFromSec,
        toSec: cutoffSec,
      });
      const maxMs = (cutoffSec + 1) * 1000 - 1;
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
      this.recordFromMs = loadFromSec * 1000;
      this.coverageFromSec = loadFromSec;
      this.coverageToSec = cutoffSec;
      this.complete = result.complete;
      this.errorDetail = undefined;
      this.tapeLoaded = true;
      this.buffering = false;
      this.flushBufferedTrades();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn('Rotation footprint history replay failed; continuing with live prints only', {
        error: message,
      });
      this.errorDetail = message;
      this.complete = false;
      this.tapeTicks = [];
      this.recordFromMs = Number.NEGATIVE_INFINITY;
      this.coverageFromSec = undefined;
      this.coverageToSec = cutoffSec;
      this.tapeLoaded = true;
      this.buffering = false;
      this.flushBufferedTrades();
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

  private getEngine(rotationTicks: number, source: FootprintClassificationSource): RotationBarEngine {
    const key = this.engineKey(rotationTicks, source);
    let engine = this.engines.get(key);
    if (engine) return engine;
    const instrument = this.getInstrument();
    if (!instrument) throw new Error('Instrument is unavailable');
    engine = new RotationBarEngine({
      tickSize: instrument.tickSize,
      rotationTicks,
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
      const changed = engine.applyTick(tick);
      if (!changed || changed.length === 0) continue;
      this.emit({
        type: 'bars',
        rotationTicks: engine.getRotationTicks(),
        source: engine.getSource(),
        bars: changed,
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
