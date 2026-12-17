import type WebSocket from 'ws';
import type { WebSocketServer } from 'ws';
import type { Logger } from '../logging.js';
import type { Bar } from '../domain/types.js';
import { MarketState } from '../domain/marketState.js';
import { MarketService, type ServiceEvent } from './marketService.js';

export interface UiHubOptions {
  pushHz?: number;
  topBookLevels?: number;
  highWaterBytes?: number;
  lowWaterBytes?: number;
  maxBarsPerMessage?: number;
  logger: Logger;
}

interface ClientState {
  ws: WebSocket;
  needsSnapshot: boolean;
}

export class UiHub {
  private readonly clients = new Map<WebSocket, ClientState>();
  private readonly pendingBars = new Map<number, Bar>();
  private dirtyState = true;
  private seq = 0;
  private readonly flushTimer: NodeJS.Timeout;
  private readonly unsubscribeService: () => void;
  private readonly pushHz: number;
  private readonly topBookLevels: number;
  private readonly highWaterBytes: number;
  private readonly lowWaterBytes: number;
  private readonly maxBarsPerMessage: number;
  private readonly logger: Logger;

  constructor(
    private readonly state: MarketState,
    service: MarketService,
    options: UiHubOptions,
  ) {
    this.logger = options.logger.child('ui-hub');
    this.pushHz = Math.max(1, Math.min(30, options.pushHz ?? 10));
    this.topBookLevels = Math.max(1, Math.min(100, options.topBookLevels ?? 10));
    this.highWaterBytes = Math.max(64, options.highWaterBytes ?? 1_000_000);
    this.lowWaterBytes = Math.min(this.highWaterBytes, Math.max(32, options.lowWaterBytes ?? 65_536));
    this.maxBarsPerMessage = Math.max(1, options.maxBarsPerMessage ?? 500);

    this.unsubscribeService = service.on((event) => this.handleServiceEvent(event));
    this.flushTimer = setInterval(() => this.flush(), Math.round(1000 / this.pushHz));
    this.flushTimer.unref?.();
  }

  attach(wss: WebSocketServer): void {
    wss.on('connection', (ws) => this.handleConnection(ws));
  }

  close(): void {
    clearInterval(this.flushTimer);
    this.unsubscribeService();
    for (const client of this.clients.keys()) {
      try {
        client.close(1001, 'server shutting down');
      } catch {
        client.terminate();
      }
    }
    this.clients.clear();
  }

  private handleConnection(ws: WebSocket): void {
    const client: ClientState = { ws, needsSnapshot: false };
    this.clients.set(ws, client);

    ws.on('message', (data) => this.handleClientMessage(ws, data));
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));

    this.sendSnapshot(client);
  }

  private handleClientMessage(ws: WebSocket, data: unknown): void {
    let text: string;
    if (typeof data === 'string') text = data;
    else if (Buffer.isBuffer(data)) text = data.toString('utf8');
    else if (Array.isArray(data)) text = Buffer.concat(data).toString('utf8');
    else text = Buffer.from(data as ArrayBuffer).toString('utf8');

    if (text.length > 2048) return;
    try {
      const message = JSON.parse(text) as { type?: string };
      if (message.type === 'ping') {
        this.sendJson(ws, { type: 'pong', serverTime: Date.now() });
      }
    } catch {
      // Ignore malformed client messages.
    }
  }

  private handleServiceEvent(event: ServiceEvent): void {
    if (event.type === 'bar') {
      this.pendingBars.set(event.bar.time, event.bar);
      this.dirtyState = true;
      return;
    }
    if (event.type === 'state' || event.type === 'status' || event.type === 'instrument' || event.type === 'ready') {
      this.dirtyState = true;
    }
  }

  private flush(): void {
    if (this.clients.size === 0) {
      this.pendingBars.clear();
      return;
    }

    const bars = [...this.pendingBars.values()].sort((a, b) => a.time - b.time);
    this.pendingBars.clear();
    const stateDirty = this.dirtyState;
    this.dirtyState = false;

    for (const client of this.clients.values()) {
      const ws = client.ws;
      if (ws.readyState !== ws.OPEN) continue;

      if (client.needsSnapshot) {
        if (ws.bufferedAmount <= this.lowWaterBytes) {
          this.sendSnapshot(client);
          client.needsSnapshot = false;
        }
        continue;
      }

      if (ws.bufferedAmount > this.highWaterBytes) {
        // Slow client: drop incremental updates and resynchronize with a full snapshot when drained.
        client.needsSnapshot = true;
        continue;
      }

      if (bars.length > 0) {
        for (let index = 0; index < bars.length; index += this.maxBarsPerMessage) {
          const chunk = bars.slice(index, index + this.maxBarsPerMessage);
          this.sendJson(ws, { type: 'bars', bars: chunk, seq: ++this.seq });
        }
      }

      if (stateDirty) {
        this.sendJson(ws, { type: 'state', state: this.state.getPublicState(++this.seq, this.topBookLevels) });
      }
    }
  }

  private sendSnapshot(client: ClientState): void {
    const ws = client.ws;
    if (ws.readyState !== ws.OPEN) return;
    this.sendJson(ws, { type: 'snapshot', snapshot: this.state.getSnapshot(++this.seq) });
  }

  private sendJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState !== ws.OPEN) return;
    try {
      ws.send(JSON.stringify(payload), { binary: false }, (error) => {
        if (error) this.logger.debug('WebSocket send failed', { error: error.message });
      });
    } catch (error) {
      this.logger.debug('WebSocket send threw', { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
