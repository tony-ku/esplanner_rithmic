import type { Logger } from '../logging.js';
import type { Bar, Instrument, ProviderStatus } from '../domain/types.js';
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
}

export class MarketService {
  private readonly listeners = new Set<ServiceListener>();
  private readonly logger: Logger;
  private initializing = false;
  private buffer: ProviderEvent[] | null = null;
  private started = false;
  private readonly unsubscribeProvider: () => void;

  constructor(
    private readonly provider: MarketDataProvider,
    readonly state: MarketState,
    private readonly options: MarketServiceOptions,
  ) {
    this.logger = options.logger.child('market');
    this.unsubscribeProvider = provider.on((event) => this.handleProviderEvent(event));
  }

  on(listener: ServiceListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.initializing = true;
    this.buffer = [];
    this.logger.info('Starting market service', { provider: this.provider.kind });

    try {
      const instrument = await this.provider.start();
      if (!this.state.instrument) {
        this.state.setInstrument(instrument);
        this.emit({ type: 'instrument', instrument });
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const fromSec = nowSec - Math.max(1, this.options.historyHours) * 3600;
      const history = await this.provider.loadHistory({
        symbol: instrument.symbol,
        exchange: instrument.exchange,
        periodSec: this.options.periodSec,
        fromSec,
        toSec: nowSec,
      });

      const appliedHistory = this.state.loadHistoryBars(history.bars);
      for (const bar of appliedHistory) this.emit({ type: 'bar', bar });
      this.logger.info('Historical bars loaded', {
        bars: appliedHistory.length,
        complete: history.complete,
        pages: history.pages,
      });

      const buffered = this.buffer ?? [];
      this.buffer = null;
      this.initializing = false;
      for (const event of buffered) this.applyLiveEvent(event);
      this.emit({ type: 'state' });
      this.emit({ type: 'ready' });
      this.logger.info('Market service ready', { bars: this.state.getBars().length });
    } catch (error) {
      this.initializing = false;
      this.buffer = null;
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
    if (this.initializing && this.buffer) {
      this.buffer.push(event);
      return;
    }
    this.applyLiveEvent(event);
  }

  private applyLiveEvent(event: ProviderEvent): void {
    if (event.type === 'trade') {
      const bar = this.state.applyTrade(event.trade);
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
