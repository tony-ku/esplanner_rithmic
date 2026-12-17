import WebSocket from 'ws';
import type { Logger } from '../../logging.js';
import { decimalsForTickSize } from '../../domain/price.js';
import type {
  Aggressor,
  Bar,
  BookLevel,
  BookSnapshot,
  BookState,
  Instrument,
  ProviderError,
  ProviderState,
  ProviderStatus,
  Quote,
  QuoteSide,
  Trade,
} from '../../domain/types.js';
import {
  ProviderEventBus,
  ProviderException,
  type HistoryRequest,
  type HistoryResult,
  type MarketDataProvider,
  type ProviderListener,
  type ProviderSnapshot,
} from '../provider.js';
import { computeBackoff } from '../reconnect.js';
import {
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_WS_MESSAGES,
  type BridgeHealthResponse,
} from './bridgeProtocol.js';

export interface PluginBridgeProviderOptions {
  httpUrl: string;
  wsUrl: string;
  token: string;
  symbol: string;
  exchange: string;
  periodSec: number;
  logger: Logger;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  requestTimeoutMs?: number;
}

interface SetupWaiter {
  predicate: (message: Record<string, any>) => boolean;
  resolve: (message: Record<string, any>) => void;
  reject: (error: ProviderException) => void;
  timer: NodeJS.Timeout;
}

function toProviderException(error: unknown, code: string, retryable: boolean): ProviderException {
  if (error instanceof ProviderException) return error;
  return new ProviderException(code, error instanceof Error ? error.message : String(error), retryable);
}

function finiteNumber(value: unknown, field: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${field}: ${String(value)}`);
  return parsed;
}

function nonNegativeInt(value: unknown, field: string, fallback?: number): number {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing ${field}`);
  }
  const parsed = finiteNumber(value, field);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Invalid ${field}: ${String(value)}`);
  return parsed;
}

function normalizeAggressor(value: unknown): Aggressor {
  if (value === 'buy' || value === 1) return 'buy';
  if (value === 'sell' || value === 2) return 'sell';
  return 'unknown';
}

function normalizeInstrument(raw: unknown): Instrument {
  if (!raw || typeof raw !== 'object') throw new Error('Bridge instrument message is missing instrument data');
  const input = raw as Record<string, any>;
  const symbol = typeof input.symbol === 'string' ? input.symbol.trim().toUpperCase() : '';
  const exchange = typeof input.exchange === 'string' ? input.exchange.trim().toUpperCase() : '';
  if (!symbol || !exchange) throw new Error('Bridge instrument requires symbol and exchange');
  const tickSize = finiteNumber(input.tickSize, 'tickSize');
  if (tickSize <= 0) throw new Error('Bridge instrument tickSize must be positive');
  const precisionRaw = input.pricePrecision;
  const pricePrecision =
    precisionRaw !== undefined && Number.isInteger(precisionRaw) && precisionRaw >= 0
      ? precisionRaw
      : decimalsForTickSize(tickSize);
  const instrument: Instrument = {
    symbol,
    exchange,
    displaySymbol: typeof input.displaySymbol === 'string' && input.displaySymbol ? input.displaySymbol : symbol,
    tickSize,
    pricePrecision: Math.min(12, pricePrecision),
    source: 'plugin',
  };
  if (typeof input.description === 'string') instrument.description = input.description;
  if (typeof input.currency === 'string') instrument.currency = input.currency;
  if (typeof input.expirationDate === 'string') instrument.expirationDate = input.expirationDate;
  if (typeof input.tickSizeType === 'string') instrument.tickSizeType = input.tickSizeType;
  if (typeof input.priceDisplayFormat === 'string') instrument.priceDisplayFormat = input.priceDisplayFormat;
  if (input.tickValue !== undefined) instrument.tickValue = finiteNumber(input.tickValue, 'tickValue');
  return instrument;
}

function normalizeQuoteSide(raw: unknown): QuoteSide | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = raw as Record<string, any>;
  const price = finiteNumber(input.price, 'quote.price');
  const size = nonNegativeInt(input.size, 'quote.size');
  const side: QuoteSide = { price, size };
  if (input.orders !== undefined) side.orders = nonNegativeInt(input.orders, 'quote.orders');
  if (input.implicitSize !== undefined) side.implicitSize = nonNegativeInt(input.implicitSize, 'quote.implicitSize');
  return side;
}

function normalizeQuote(raw: unknown, fallbackSymbol: string, fallbackExchange: string): Quote {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid quote payload');
  const input = raw as Record<string, any>;
  const quote: Quote = {
    symbol: typeof input.symbol === 'string' && input.symbol ? input.symbol : fallbackSymbol,
    exchange: typeof input.exchange === 'string' && input.exchange ? input.exchange : fallbackExchange,
    timeMs: input.timeMs !== undefined ? finiteNumber(input.timeMs, 'quote.timeMs') : Date.now(),
  };
  const bid = normalizeQuoteSide(input.bid);
  const ask = normalizeQuoteSide(input.ask);
  if (bid) quote.bid = bid;
  if (ask) quote.ask = ask;
  if (input.leanPrice !== undefined && input.leanPrice !== null) {
    quote.leanPrice = finiteNumber(input.leanPrice, 'quote.leanPrice');
  }
  if (input.isSnapshot) quote.isSnapshot = true;
  return quote;
}

function normalizeBookLevels(raw: unknown, field: string): BookLevel[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`Invalid ${field}[${index}]`);
    const level = item as Record<string, any>;
    return {
      price: finiteNumber(level.price, `${field}[${index}].price`),
      size: nonNegativeInt(level.size, `${field}[${index}].size`),
      orders: nonNegativeInt(level.orders, `${field}[${index}].orders`, 0),
      implicitSize: nonNegativeInt(level.implicitSize, `${field}[${index}].implicitSize`, 0),
    };
  });
}

function normalizeBook(raw: unknown, fallbackSymbol: string, fallbackExchange: string): BookSnapshot {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid book payload');
  const input = raw as Record<string, any>;
  const state: BookState =
    input.state === 'synced' || input.state === 'stale' || input.state === 'unavailable' ? input.state : 'stale';
  const book: BookSnapshot = {
    symbol: typeof input.symbol === 'string' && input.symbol ? input.symbol : fallbackSymbol,
    exchange: typeof input.exchange === 'string' && input.exchange ? input.exchange : fallbackExchange,
    bids: normalizeBookLevels(input.bids, 'bids').sort((a, b) => b.price - a.price),
    asks: normalizeBookLevels(input.asks, 'asks').sort((a, b) => a.price - b.price),
    timeMs: input.timeMs !== undefined ? finiteNumber(input.timeMs, 'book.timeMs') : Date.now(),
    state,
  };
  if (input.updateType !== undefined) book.updateType = finiteNumber(input.updateType, 'book.updateType');
  return book;
}

function normalizeTrade(raw: unknown, fallbackSymbol: string, fallbackExchange: string, forceSnapshot = false): Trade {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid trade payload');
  const input = raw as Record<string, any>;
  const gatewayTimeMs = finiteNumber(input.gatewayTimeMs ?? input.eventTimeMs, 'trade.gatewayTimeMs');
  const eventTimeMs = finiteNumber(input.eventTimeMs ?? gatewayTimeMs, 'trade.eventTimeMs');
  const trade: Trade = {
    seq: nonNegativeInt(input.seq, 'trade.seq', 0),
    symbol: typeof input.symbol === 'string' && input.symbol ? input.symbol : fallbackSymbol,
    exchange: typeof input.exchange === 'string' && input.exchange ? input.exchange : fallbackExchange,
    price: finiteNumber(input.price, 'trade.price'),
    size: nonNegativeInt(input.size, 'trade.size'),
    aggressor: normalizeAggressor(input.aggressor),
    eventTimeMs,
    gatewayTimeMs,
  };
  if (input.sourceTimeMs !== undefined) trade.sourceTimeMs = finiteNumber(input.sourceTimeMs, 'trade.sourceTimeMs');
  if (input.cumulativeVolume !== undefined) {
    trade.cumulativeVolume = nonNegativeInt(input.cumulativeVolume, 'trade.cumulativeVolume');
  }
  if (input.netChange !== undefined) trade.netChange = finiteNumber(input.netChange, 'trade.netChange');
  if (input.percentChange !== undefined) trade.percentChange = finiteNumber(input.percentChange, 'trade.percentChange');
  if (input.vwap !== undefined) trade.vwap = finiteNumber(input.vwap, 'trade.vwap');
  if (typeof input.exchangeOrderId === 'string') trade.exchangeOrderId = input.exchangeOrderId;
  if (typeof input.aggressorExchangeOrderId === 'string') {
    trade.aggressorExchangeOrderId = input.aggressorExchangeOrderId;
  }
  if (forceSnapshot || input.isSnapshot) trade.isSnapshot = true;
  return trade;
}

function normalizeBar(raw: unknown, sourceDefault: 'rithmic-history' | 'rithmic-live'): Bar {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid bar payload');
  const input = raw as Record<string, any>;
  const bar: Bar = {
    time: nonNegativeInt(input.time, 'bar.time'),
    open: finiteNumber(input.open, 'bar.open'),
    high: finiteNumber(input.high, 'bar.high'),
    low: finiteNumber(input.low, 'bar.low'),
    close: finiteNumber(input.close, 'bar.close'),
    volume: nonNegativeInt(input.volume, 'bar.volume', 0),
    trades: nonNegativeInt(input.trades, 'bar.trades', 0),
    buyVolume: nonNegativeInt(input.buyVolume, 'bar.buyVolume', 0),
    sellVolume: nonNegativeInt(input.sellVolume, 'bar.sellVolume', 0),
    status: 'official',
    source: input.source === 'rithmic-history' || input.source === 'rithmic-live' ? input.source : sourceDefault,
  };
  if (bar.open <= 0 || bar.high <= 0 || bar.low <= 0 || bar.close <= 0) throw new Error('Invalid bar prices');
  if (bar.time <= 0) throw new Error('Invalid bar time');
  return bar;
}

export class PluginBridgeProvider implements MarketDataProvider {
  readonly kind = 'plugin' as const;
  private readonly opts: PluginBridgeProviderOptions;
  private readonly logger: Logger;
  private readonly bus = new ProviderEventBus();
  private readonly httpBase: string;
  private ws?: WebSocket;
  private connected = false;
  private started = false;
  private stopping = false;
  private reconnectLoopActive = false;
  private instrumentValue?: Instrument;
  private tradeValue?: Trade;
  private quoteValue?: Quote;
  private bookValue?: BookSnapshot;
  private targetSymbol: string;
  private targetExchange: string;
  private readonly waiters = new Set<SetupWaiter>();
  private sleepTimer?: NodeJS.Timeout;
  private sleepResolve?: () => void;
  private historyAvailable: boolean | null = null;
  private lastMessageAt = 0;
  private lastTradeAt = 0;
  private connectedAt?: number;
  private lastHistoryRequest?: HistoryRequest;
  private watermarkOfficialClose?: number;
  private gapBackfillInFlight = false;
  private gapBackfillQueued = false;
  private status: ProviderStatus;

  constructor(options: PluginBridgeProviderOptions) {
    this.opts = options;
    this.logger = options.logger.child('plugin');
    this.httpBase = options.httpUrl.replace(/\/+$/, '');
    this.targetSymbol = options.symbol.toUpperCase();
    this.targetExchange = options.exchange.toUpperCase();
    this.status = {
      provider: 'plugin',
      state: 'idle',
      plants: { bridge: 'disconnected' },
      historyAvailable: null,
    };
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
    if (this.tradeValue) snapshot.lastTrade = this.tradeValue;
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
    let attempt = 0;
    this.updateStatus('connecting', 'Connecting to R|API+ bridge');

    while (!this.stopping) {
      try {
        return await this.connectOnce();
      } catch (error) {
        const pe = toProviderException(error, 'BRIDGE_UNAVAILABLE', true);
        if (this.stopping || pe.code === 'STOPPED') throw pe;
        this.logger.warn('Bridge connection attempt failed', { code: pe.code, error: pe.message });
        if (!pe.retryable) {
          this.updateStatus('auth_failed', pe.message, pe);
          throw pe;
        }
        this.bus.emit({ type: 'error', error: pe.toProviderError() });
        this.updateStatus('reconnecting', pe.message, pe);
        await this.sleep(computeBackoff(attempt, {
          baseMs: this.opts.reconnectBaseMs ?? 1000,
          maxMs: this.opts.reconnectMaxMs ?? 30000,
        }));
        attempt += 1;
      }
    }
    throw new ProviderException('STOPPED', 'Plugin bridge provider stopped', false);
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.connected = false;
    this.connectedAt = undefined;
    this.cancelSleep();
    this.rejectAllWaiters(new ProviderException('STOPPED', 'Provider stopped', false));
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      try {
        ws.close(1000, 'shutdown');
      } catch {
        ws.terminate();
      }
    }
    this.updateStatus('stopped', 'Stopped');
  }

  async loadHistory(request: HistoryRequest): Promise<HistoryResult> {
    if (this.stopping) return { bars: [], complete: false, pages: 0 };
    this.lastHistoryRequest = { ...request };
    this.updateStatus('backfilling', 'Loading history from bridge');
    try {
      const result = await this.fetchBars(request);
      this.updateWatermarkFromBars(result.bars);
      this.historyAvailable = true;
      this.updateStatus(
        this.connected ? (result.complete ? 'live' : 'degraded') : 'reconnecting',
        result.complete ? undefined : 'History returned by bridge was incomplete',
      );
      return result;
    } catch (error) {
      const pe = toProviderException(error, 'BRIDGE_HISTORY_FAILED', true);
      this.historyAvailable = false;
      this.logger.warn('Bridge history request failed; continuing with live ticks only', {
        code: pe.code,
        error: pe.message,
      });
      this.bus.emit({ type: 'error', error: pe.toProviderError() });
      this.updateStatus('degraded', pe.message, pe);
      return { bars: [], complete: false, pages: 0 };
    }
  }

  private async fetchBars(request: HistoryRequest): Promise<HistoryResult> {
    const url = new URL(`${this.httpBase}/v1/bars`);
    url.searchParams.set('symbol', request.symbol);
    url.searchParams.set('exchange', request.exchange);
    url.searchParams.set('periodSec', String(request.periodSec));
    url.searchParams.set('fromSec', String(request.fromSec));
    url.searchParams.set('toSec', String(request.toSec));
    const response = await this.fetchWithTimeout(url.toString(), 'GET', this.opts.requestTimeoutMs ?? 15000);
    if (response.status === 401 || response.status === 403) {
      throw new ProviderException('BRIDGE_AUTH_FAILED', 'Bridge rejected the bearer token', false);
    }
    if (!response.ok) {
      throw new ProviderException('BRIDGE_HISTORY_FAILED', `Bridge /v1/bars returned HTTP ${response.status}`, true);
    }
    const payload = (await response.json()) as Record<string, any>;
    const rawBars = Array.isArray(payload.bars) ? payload.bars : [];
    const bars: Bar[] = [];
    for (const raw of rawBars) {
      try {
        bars.push(normalizeBar(raw, 'rithmic-history'));
      } catch (error) {
        this.logger.warn('Skipping invalid bridge history bar', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    bars.sort((a, b) => a.time - b.time);
    const complete = payload.complete === true;
    const pages = typeof payload.pages === 'number' && Number.isFinite(payload.pages) ? payload.pages : 1;
    return { bars, complete, pages };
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
    if (!this.connected || !this.lastHistoryRequest || this.stopping) return;
    if (this.gapBackfillInFlight) {
      this.gapBackfillQueued = true;
      return;
    }
    this.gapBackfillInFlight = true;
    void this.runGapBackfill();
  }

  private async runGapBackfill(): Promise<void> {
    try {
      const base = this.lastHistoryRequest;
      if (!base || !this.connected) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const fromSec = this.watermarkOfficialClose ?? base.fromSec;
      if (fromSec >= nowSec) return;
      const previousWatermark = this.watermarkOfficialClose;
      const result = await this.fetchBars({ ...base, fromSec, toSec: nowSec });
      if (this.stopping) return;
      let newest = previousWatermark;
      for (const bar of result.bars) {
        const close = bar.time + this.opts.periodSec;
        if (previousWatermark === undefined || close > previousWatermark) {
          this.bus.emit({ type: 'officialBar', bar });
        }
        if (newest === undefined || close > newest) newest = close;
      }
      this.watermarkOfficialClose = newest;
      this.historyAvailable = true;
      if (result.complete) {
        this.updateStatus(this.connected ? 'live' : 'reconnecting');
      } else {
        this.updateStatus('degraded', 'Bridge gap backfill was incomplete');
      }
    } catch (error) {
      if (this.stopping) return;
      const pe = toProviderException(error, 'BRIDGE_GAP_BACKFILL_FAILED', true);
      this.historyAvailable = false;
      this.logger.warn('Bridge gap backfill failed', { code: pe.code, error: pe.message });
      this.bus.emit({ type: 'error', error: pe.toProviderError() });
      this.updateStatus('degraded', pe.message, pe);
    } finally {
      this.gapBackfillInFlight = false;
      if (this.gapBackfillQueued && !this.stopping) {
        this.gapBackfillQueued = false;
        this.scheduleGapBackfill();
      }
    }
  }

  private async connectOnce(): Promise<Instrument> {
    if (this.stopping) throw new ProviderException('STOPPED', 'Provider stopped', false);
    await this.checkHealth();
    if (this.stopping) throw new ProviderException('STOPPED', 'Provider stopped', false);

    const ws = new WebSocket(this.opts.wsUrl, {
      headers: { Authorization: `Bearer ${this.opts.token}` },
      handshakeTimeout: this.opts.requestTimeoutMs ?? 15000,
      perMessageDeflate: false,
      maxPayload: 16 * 1024 * 1024,
    });
    this.ws = ws;
    ws.on('message', (data, isBinary) => {
      if (ws !== this.ws) return;
      if (isBinary) return;
      const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      this.handleMessage(ws, buffer.toString('utf8'));
    });
    ws.on('error', (error) => {
      if (ws !== this.ws) return;
      this.logger.debug('Bridge WebSocket error', { error: error.message });
    });
    ws.on('close', (code, reason) => {
      if (ws !== this.ws) return;
      this.handleSocketClose(ws, code, reason.toString());
    });

    try {
      const timeoutMs = this.opts.requestTimeoutMs ?? 15000;
      // Register waiters BEFORE awaiting open/sending subscribe: the bridge can
      // send hello/instrument immediately in the same event-loop turn as open/ack.
      const helloPromise = this.waitForMessage(
        ws,
        (message) => message.type === BRIDGE_WS_MESSAGES.HELLO,
        timeoutMs,
        'hello',
      );
      const instrumentPromise = this.waitForMessage(
        ws,
        (message) => message.type === BRIDGE_WS_MESSAGES.INSTRUMENT && message.instrument !== undefined,
        timeoutMs,
        'instrument',
      );
      await this.waitForOpen(ws, timeoutMs);
      if (this.stopping) throw new ProviderException('STOPPED', 'Provider stopped', false);
      const hello = await helloPromise;
      if (this.stopping) throw new ProviderException('STOPPED', 'Provider stopped', false);
      if (hello.protocol !== BRIDGE_PROTOCOL_VERSION || hello.source !== 'plugin') {
        throw new ProviderException(
          'BRIDGE_PROTOCOL_MISMATCH',
          `Bridge protocol mismatch: expected v${BRIDGE_PROTOCOL_VERSION}, received ${String(hello.protocol)}`,
          false,
        );
      }

      ws.send(
        JSON.stringify({
          type: BRIDGE_WS_MESSAGES.SUBSCRIBE,
          symbol: this.targetSymbol,
          exchange: this.targetExchange,
          periodSec: this.opts.periodSec,
        }),
      );
      const instrumentMessage = await instrumentPromise;
      if (this.stopping) throw new ProviderException('STOPPED', 'Provider stopped', false);
      const instrument = normalizeInstrument(instrumentMessage.instrument);
      const isReconnect = this.connectedAt !== undefined;
      this.instrumentValue = instrument;
      this.targetSymbol = instrument.symbol;
      this.targetExchange = instrument.exchange;
      this.connected = true;
      if (!this.connectedAt) this.connectedAt = Date.now();
      this.logger.info('Connected to R|API+ bridge', {
        symbol: instrument.symbol,
        exchange: instrument.exchange,
      });
      this.updateStatus(
        this.historyAvailable === false ? 'degraded' : 'live',
        this.historyAvailable === false ? 'History unavailable via bridge' : undefined,
      );
      if (isReconnect) this.scheduleGapBackfill();
      return instrument;
    } catch (error) {
      this.rejectAllWaiters(toProviderException(error, 'BRIDGE_SETUP_FAILED', true));
      if (this.ws === ws) this.ws = undefined;
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      if (this.stopping) throw new ProviderException('STOPPED', 'Provider stopped', false);
      throw toProviderException(error, 'BRIDGE_SETUP_FAILED', true);
    }
  }

  private async checkHealth(): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchWithTimeout(`${this.httpBase}/health`, 'GET', this.opts.requestTimeoutMs ?? 15000);
    } catch (error) {
      throw new ProviderException(
        'BRIDGE_UNAVAILABLE',
        `R|API+ bridge is not reachable at ${this.httpBase}: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new ProviderException('BRIDGE_AUTH_FAILED', 'Bridge rejected the bearer token', false);
    }
    if (!response.ok) {
      throw new ProviderException('BRIDGE_UNAVAILABLE', `Bridge /health returned HTTP ${response.status}`, true);
    }
    let health: BridgeHealthResponse;
    try {
      health = (await response.json()) as BridgeHealthResponse;
    } catch {
      throw new ProviderException('BRIDGE_PROTOCOL_ERROR', 'Bridge /health returned invalid JSON', true);
    }
    if (health.protocol !== undefined && health.protocol !== BRIDGE_PROTOCOL_VERSION) {
      throw new ProviderException(
        'BRIDGE_PROTOCOL_MISMATCH',
        `Bridge /health protocol ${String(health.protocol)} does not match ${BRIDGE_PROTOCOL_VERSION}`,
        false,
      );
    }
    if (health.ok === false) {
      throw new ProviderException('BRIDGE_UNHEALTHY', 'Bridge reported unhealthy', true);
    }
    if (health.pluginConnected !== true) {
      throw new ProviderException(
        'PLUGIN_NOT_CONNECTED',
        'Trader Pro is not running with Allow Plugins enabled, or the R|API+ bridge is not logged in',
        true,
      );
    }
  }

  private async fetchWithTimeout(url: string, method: string, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
    try {
      return await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${this.opts.token}` },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private waitForOpen(ws: WebSocket, timeoutMs: number): Promise<void> {
    if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        ws.off('open', onOpen);
        ws.off('error', onError);
        ws.off('close', onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(new ProviderException('BRIDGE_UNAVAILABLE', `Bridge WebSocket error: ${error.message}`, true));
      };
      const onClose = () => {
        cleanup();
        reject(new ProviderException('BRIDGE_DISCONNECTED', 'Bridge closed before WebSocket opened', true));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new ProviderException('BRIDGE_TIMEOUT', 'Timed out opening bridge WebSocket', true));
      }, Math.max(1, timeoutMs));
      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.once('close', onClose);
    });
  }

  private waitForMessage(
    ws: WebSocket,
    predicate: (message: Record<string, any>) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<Record<string, any>> {
    return new Promise<Record<string, any>>((resolve, reject) => {
      const waiter: SetupWaiter = {
        predicate,
        resolve: (message) => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => {
          waiter.reject(new ProviderException('BRIDGE_TIMEOUT', `Timed out waiting for bridge ${label}`, true));
        }, Math.max(1, timeoutMs)),
      };
      this.waiters.add(waiter);
      if (ws.readyState >= WebSocket.CLOSING) {
        waiter.reject(new ProviderException('BRIDGE_DISCONNECTED', 'Bridge WebSocket closed', true));
      }
    });
  }

  private rejectAllWaiters(error: ProviderException): void {
    for (const waiter of [...this.waiters]) waiter.reject(error);
  }

  private handleSocketClose(ws: WebSocket, code: number, reason: string): void {
    if (ws !== this.ws) return;
    const wasConnected = this.connected;
    this.ws = undefined;
    this.connected = false;
    this.rejectAllWaiters(
      new ProviderException('BRIDGE_DISCONNECTED', `Bridge connection closed (${code}${reason ? `: ${reason}` : ''})`, true),
    );
    if (this.stopping) return;
    if (!wasConnected) {
      // Initial connectOnce handles its own retry via rejected waiters.
      return;
    }

    const error = new ProviderException('BRIDGE_DISCONNECTED', 'R|API+ bridge connection lost', true);
    this.logger.warn('Bridge connection lost; reconnecting');
    this.quoteValue = {
      symbol: this.targetSymbol,
      exchange: this.targetExchange,
      timeMs: Date.now(),
    };
    this.bus.emit({ type: 'quote', quote: this.quoteValue });
    this.bookValue = {
      symbol: this.targetSymbol,
      exchange: this.targetExchange,
      bids: [],
      asks: [],
      timeMs: Date.now(),
      state: 'unavailable',
    };
    this.bus.emit({ type: 'book', book: this.bookValue });
    this.bus.emit({ type: 'error', error: error.toProviderError() });
    this.updateStatus('reconnecting', error.message, error);
    this.scheduleReconnectLoop();
  }

  private scheduleReconnectLoop(): void {
    if (this.reconnectLoopActive || this.stopping) return;
    this.reconnectLoopActive = true;
    void (async () => {
      let attempt = 0;
      while (!this.stopping) {
        await this.sleep(computeBackoff(attempt, {
          baseMs: this.opts.reconnectBaseMs ?? 1000,
          maxMs: this.opts.reconnectMaxMs ?? 30000,
        }));
        if (this.stopping) break;
        try {
          await this.connectOnce();
          this.reconnectLoopActive = false;
          return;
        } catch (error) {
          const pe = toProviderException(error, 'BRIDGE_UNAVAILABLE', true);
          if (this.stopping || pe.code === 'STOPPED') break;
          this.logger.warn('Bridge reconnect failed', { code: pe.code, error: pe.message });
          if (!pe.retryable) {
            this.updateStatus('auth_failed', pe.message, pe);
            this.reconnectLoopActive = false;
            return;
          }
          this.updateStatus('reconnecting', pe.message, pe);
          attempt += 1;
        }
      }
      this.reconnectLoopActive = false;
    })();
  }

  private handleMessage(ws: WebSocket, text: string): void {
    if (ws !== this.ws) return;
    let message: Record<string, any>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object') return;
      message = parsed as Record<string, any>;
    } catch {
      this.logger.warn('Ignoring non-JSON bridge message');
      return;
    }
    if (typeof message.type !== 'string') return;
    this.lastMessageAt = Date.now();

    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(message)) waiter.resolve(message);
    }

    try {
      switch (message.type) {
        case BRIDGE_WS_MESSAGES.HELLO:
          return;
        case BRIDGE_WS_MESSAGES.INSTRUMENT: {
          const instrument = normalizeInstrument(message.instrument);
          this.instrumentValue = instrument;
          this.targetSymbol = instrument.symbol;
          this.targetExchange = instrument.exchange;
          this.bus.emit({ type: 'instrument', instrument });
          return;
        }
        case BRIDGE_WS_MESSAGES.SNAPSHOT: {
          if (message.lastTrade) {
            const trade = normalizeTrade(message.lastTrade, this.targetSymbol, this.targetExchange, true);
            this.tradeValue = trade;
            this.bus.emit({ type: 'trade', trade });
          }
          if (message.quote) {
            const quote = normalizeQuote(message.quote, this.targetSymbol, this.targetExchange);
            this.quoteValue = quote;
            this.bus.emit({ type: 'quote', quote });
          }
          if (message.book) {
            const book = normalizeBook(message.book, this.targetSymbol, this.targetExchange);
            this.bookValue = book;
            this.bus.emit({ type: 'book', book });
          }
          return;
        }
        case BRIDGE_WS_MESSAGES.TRADE: {
          const trade = normalizeTrade(message.trade, this.targetSymbol, this.targetExchange);
          this.tradeValue = trade;
          this.lastTradeAt = Date.now();
          this.bus.emit({ type: 'trade', trade });
          return;
        }
        case BRIDGE_WS_MESSAGES.QUOTE: {
          const quote = normalizeQuote(message.quote, this.targetSymbol, this.targetExchange);
          this.quoteValue = quote;
          this.bus.emit({ type: 'quote', quote });
          return;
        }
        case BRIDGE_WS_MESSAGES.BOOK: {
          const book = normalizeBook(message.book, this.targetSymbol, this.targetExchange);
          this.bookValue = book;
          this.bus.emit({ type: 'book', book });
          return;
        }
        case BRIDGE_WS_MESSAGES.OFFICIAL_BAR: {
          const rawBar = message.bar ?? message;
          const bar = normalizeBar(rawBar, 'rithmic-live');
          this.updateWatermarkFromBars([bar]);
          this.bus.emit({ type: 'officialBar', bar });
          return;
        }
        case BRIDGE_WS_MESSAGES.STATUS: {
          this.logger.debug('Bridge status', { state: message.state, detail: message.detail });
          return;
        }
        case BRIDGE_WS_MESSAGES.ERROR: {
          const raw = message.error ?? {};
          const error: ProviderError = {
            code: typeof raw.code === 'string' ? raw.code : 'BRIDGE_ERROR',
            message: typeof raw.message === 'string' ? raw.message : 'Bridge reported an error',
            retryable: Boolean(raw.retryable),
            at: Date.now(),
          };
          this.logger.warn('Bridge error event', { code: error.code, error: error.message });
          this.bus.emit({ type: 'error', error });
          return;
        }
        default:
          return;
      }
    } catch (error) {
      this.logger.warn('Invalid bridge message payload', {
        type: message.type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.sleepResolve = () => {
        if (this.sleepTimer) clearTimeout(this.sleepTimer);
        this.sleepTimer = undefined;
        this.sleepResolve = undefined;
        resolve();
      };
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = undefined;
        this.sleepResolve = undefined;
        resolve();
      }, Math.max(1, ms));
    });
  }

  private cancelSleep(): void {
    if (this.sleepResolve) this.sleepResolve();
  }

  private updateStatus(state: ProviderState, detail?: string, error?: ProviderException): void {
    const bridgeState =
      state === 'live' || state === 'degraded' || state === 'backfilling'
        ? 'ready'
        : state === 'reconnecting'
          ? 'reconnecting'
          : state === 'auth_failed'
            ? 'auth_failed'
            : state === 'stopped'
              ? 'stopped'
              : state === 'idle'
                ? 'disconnected'
                : 'connecting';
    const next: ProviderStatus = {
      provider: 'plugin',
      state,
      plants: { bridge: bridgeState },
      historyAvailable: this.historyAvailable,
    };
    if (detail) next.detail = detail;
    if (error) next.error = error.toProviderError();
    if (this.lastMessageAt) next.lastMessageAt = this.lastMessageAt;
    if (this.lastTradeAt) next.lastTradeAt = this.lastTradeAt;
    if (this.connectedAt) next.connectedAt = this.connectedAt;
    if (this.bookValue) next.bookState = this.bookValue.state;
    const changed = JSON.stringify(next) !== JSON.stringify(this.status);
    this.status = next;
    if (changed) this.bus.emit({ type: 'status', status: { ...next, plants: { ...next.plants } } });
  }
}
