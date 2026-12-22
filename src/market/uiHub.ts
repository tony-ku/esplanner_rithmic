import type WebSocket from 'ws';
import type { WebSocketServer } from 'ws';
import type { Logger } from '../logging.js';
import type {
  Bar,
  FootprintClassificationSource,
  FootprintMinute,
  MboActivityBucket,
  RotationFootprintBar,
  RotationMode,
} from '../domain/types.js';
import { resolveRotationFormation } from '../domain/footprint.js';
import type { HeatmapBucket } from '../domain/heatmap.js';
import { MarketState } from '../domain/marketState.js';
import { MarketService, type ServiceEvent } from './marketService.js';

interface FootprintSubscription {
  rotationTicks: number;
  rotationMode: RotationMode;
  minLegTicks: number;
  retracePct: number;
  source: FootprintClassificationSource;
}

interface PendingFootprintBars {
  rotationTicks: number;
  rotationMode: RotationMode;
  minLegTicks: number;
  retracePct: number;
  source: FootprintClassificationSource;
  bars: Map<number, RotationFootprintBar>;
  removedSeqs: Set<number>;
}

export interface UiHubOptions {
  pushHz?: number;
  topBookLevels?: number;
  highWaterBytes?: number;
  lowWaterBytes?: number;
  maxBarsPerMessage?: number;
  logger: Logger;
}

interface MboSubscription {
  levels: number;
  depthTicks?: number;
  orders: number;
}

interface HeatmapSubscription {
  historyMs: number;
}

interface ClientState {
  ws: WebSocket;
  needsSnapshot: boolean;
  footprint?: FootprintSubscription;
  tpo?: boolean;
  mbo?: MboSubscription;
  heatmap?: HeatmapSubscription;
}

export class UiHub {
  private readonly clients = new Map<WebSocket, ClientState>();
  private readonly pendingBars = new Map<number, Bar>();
  private readonly pendingMinutes = new Map<number, FootprintMinute>();
  private readonly pendingMboActivity = new Map<number, MboActivityBucket>();
  private readonly pendingFootprintBars = new Map<string, PendingFootprintBars>();
  private readonly pendingHeatmapBuckets = new Map<number, HeatmapBucket>();
  private minutesResetPending = false;
  private footprintResetPending = false;
  private heatmapResetPending = false;
  private mboDirty = false;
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
    private readonly service: MarketService,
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
      const message = JSON.parse(text) as {
        type?: string;
        rotationTicks?: number;
        rotationMode?: string;
        minLegTicks?: number;
        retracePct?: number;
        source?: string;
        levels?: number;
        depthTicks?: number;
        orders?: number;
        historyMs?: number;
        beforeMs?: number;
        limitMs?: number;
        targetMs?: number;
      };
      if (message.type === 'ping') {
        this.sendJson(ws, { type: 'pong', serverTime: Date.now() });
        return;
      }
      const client = this.clients.get(ws);
      if (!client) return;
      if (message.type === 'footprint-subscribe') {
        const n = Math.floor(Number(message.rotationTicks ?? 4));
        const rotationTicks = Number.isFinite(n) && n >= 1 && n <= 200 ? n : 4;
        const source: FootprintClassificationSource = message.source === 'rithmic' ? 'rithmic' : 'rotation';
        const formation = resolveRotationFormation(rotationTicks, {
          rotationMode: message.rotationMode,
          minLegTicks: message.minLegTicks,
          retracePct: message.retracePct,
        });
        client.footprint = { rotationTicks, ...formation, source };
        return;
      }
      if (message.type === 'tpo-subscribe') {
        client.tpo = true;
        return;
      }
      if (message.type === 'mbo-subscribe') {
        const levelsRaw = Math.floor(Number(message.levels ?? 20));
        const levels = Number.isFinite(levelsRaw) ? Math.max(1, Math.min(200, levelsRaw)) : 20;
        const depthRaw = Number(message.depthTicks);
        const depthTicks = Number.isFinite(depthRaw) && depthRaw > 0 ? Math.max(1, Math.min(10000, depthRaw)) : undefined;
        const ordersRaw = Math.floor(Number(message.orders ?? 12));
        const orders = Number.isFinite(ordersRaw) ? Math.max(1, Math.min(500, ordersRaw)) : 12;
        client.mbo = { levels, orders, ...(depthTicks !== undefined ? { depthTicks } : {}) };
        this.sendMboSnapshot(client);
        return;
      }
      if (message.type === 'mbo-unsubscribe') {
        delete client.mbo;
        return;
      }
      if (message.type === 'heatmap-subscribe') {
        const historyRaw = Number(message.historyMs ?? 15 * 60 * 1000);
        const historyMs = Number.isFinite(historyRaw)
          ? Math.max(60_000, Math.min(30 * 60_000, Math.floor(historyRaw)))
          : 15 * 60_000;
        client.heatmap = { historyMs };
        this.sendHeatmapSnapshot(client);
        return;
      }
      if (message.type === 'heatmap-unsubscribe') {
        delete client.heatmap;
        return;
      }
      if (message.type === 'heatmap-history') {
        const beforeRaw = Number(message.beforeMs);
        const limitRaw = Number(message.limitMs ?? client.heatmap?.historyMs ?? 15 * 60 * 1000);
        try {
          const targetRaw = Number(message.targetMs ?? 1000);
          const result = this.service.getHeatmapHistory(
            Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : Date.now(),
            Number.isFinite(limitRaw) ? limitRaw : 15 * 60 * 1000,
            Number.isFinite(targetRaw) ? targetRaw : 1000,
          );
          this.sendJson(ws, { type: 'heatmap-history', ...result, seq: ++this.seq });
        } catch (error) {
          this.sendJson(ws, {
            type: 'heatmap-history',
            buckets: [],
            hasMore: false,
            error: error instanceof Error ? error.message : 'heatmap history unavailable',
            seq: ++this.seq,
          });
        }
        return;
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
    if (event.type === 'minute') {
      this.pendingMinutes.set(event.minute.time, event.minute);
      return;
    }
    if (event.type === 'minutesReset') {
      this.minutesResetPending = true;
      return;
    }
    if (event.type === 'footprintBars') {
      const key = `${event.source}:${event.rotationTicks}:${event.rotationMode}:${event.minLegTicks}:${event.retracePct}`;
      let entry = this.pendingFootprintBars.get(key);
      if (!entry) {
        entry = {
          rotationTicks: event.rotationTicks,
          rotationMode: event.rotationMode,
          minLegTicks: event.minLegTicks,
          retracePct: event.retracePct,
          source: event.source,
          bars: new Map(),
          removedSeqs: new Set(),
        };
        this.pendingFootprintBars.set(key, entry);
      }
      for (const seq of event.removedSeqs) {
        entry.bars.delete(seq);
        entry.removedSeqs.add(seq);
      }
      for (const bar of event.bars) {
        entry.removedSeqs.delete(bar.seq);
        entry.bars.set(bar.seq, bar);
      }
      return;
    }
    if (event.type === 'footprintReset') {
      this.footprintResetPending = true;
      return;
    }
    if (event.type === 'mbo') {
      this.mboDirty = true;
      return;
    }
    if (event.type === 'mboActivity') {
      for (const bucket of event.buckets) this.pendingMboActivity.set(bucket.time, bucket);
      return;
    }
    if (event.type === 'heatmapBucket') {
      this.pendingHeatmapBuckets.set(event.bucket.timeMs, event.bucket);
      return;
    }
    if (event.type === 'heatmapReset') {
      this.heatmapResetPending = true;
      return;
    }
    if (event.type === 'state' || event.type === 'status' || event.type === 'instrument' || event.type === 'ready') {
      this.dirtyState = true;
    }
  }

  private sendMboSnapshot(client: ClientState): void {
    if (!client.mbo) return;
    this.sendJson(client.ws, {
      type: 'mbo-snapshot',
      mbo: this.state.getMboSnapshot(client.mbo),
      seq: ++this.seq,
    });
  }

  private sendHeatmapSnapshot(client: ClientState): void {
    if (!client.heatmap) return;
    try {
      const result = this.service.getHeatmapSnapshot(client.heatmap.historyMs);
      this.sendJson(client.ws, { type: 'heatmap-snapshot', ...result, seq: ++this.seq });
    } catch (error) {
      this.sendJson(client.ws, {
        type: 'heatmap-snapshot',
        buckets: [],
        hasMore: false,
        error: error instanceof Error ? error.message : 'heatmap unavailable',
        seq: ++this.seq,
      });
    }
  }

  private flush(): void {
    if (this.clients.size === 0) {
      this.pendingBars.clear();
      this.pendingMinutes.clear();
      this.pendingMboActivity.clear();
      this.pendingFootprintBars.clear();
      this.pendingHeatmapBuckets.clear();
      this.minutesResetPending = false;
      this.footprintResetPending = false;
      this.heatmapResetPending = false;
      this.mboDirty = false;
      this.dirtyState = false;
      return;
    }

    const bars = [...this.pendingBars.values()].sort((a, b) => a.time - b.time);
    this.pendingBars.clear();
    const minutes = [...this.pendingMinutes.values()].sort((a, b) => a.time - b.time);
    this.pendingMinutes.clear();
    const activityBuckets = [...this.pendingMboActivity.values()].sort((a, b) => a.time - b.time);
    this.pendingMboActivity.clear();
    const footprintBars = [...this.pendingFootprintBars.values()].map((entry) => ({
      rotationTicks: entry.rotationTicks,
      rotationMode: entry.rotationMode,
      minLegTicks: entry.minLegTicks,
      retracePct: entry.retracePct,
      source: entry.source,
      bars: [...entry.bars.values()].sort((a, b) => a.seq - b.seq),
      removedSeqs: [...entry.removedSeqs].sort((a, b) => a - b),
    }));
    this.pendingFootprintBars.clear();
    const heatmapBuckets = [...this.pendingHeatmapBuckets.values()].sort((a, b) => a.timeMs - b.timeMs);
    this.pendingHeatmapBuckets.clear();
    const minutesReset = this.minutesResetPending;
    this.minutesResetPending = false;
    const footprintReset = this.footprintResetPending;
    this.footprintResetPending = false;
    const heatmapReset = this.heatmapResetPending;
    this.heatmapResetPending = false;
    const mboDirty = this.mboDirty;
    this.mboDirty = false;
    const stateDirty = this.dirtyState;
    this.dirtyState = false;

    for (const client of this.clients.values()) {
      const ws = client.ws;
      if (ws.readyState !== ws.OPEN) continue;

      if (client.needsSnapshot) {
        if (ws.bufferedAmount <= this.lowWaterBytes) {
          this.sendSnapshot(client);
          if (client.mbo) this.sendMboSnapshot(client);
          if (client.heatmap) this.sendHeatmapSnapshot(client);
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

      if (client.tpo) {
        if (minutesReset) this.sendJson(ws, { type: 'minutes-reset' });
        if (minutes.length > 0) {
          this.sendJson(ws, { type: 'minutes', minutes, seq: ++this.seq });
        }
      }

      if (client.mbo && mboDirty) {
        this.sendJson(ws, {
          type: 'mbo',
          mbo: this.state.getMboSnapshot(client.mbo),
          seq: ++this.seq,
        });
      }

      if (client.footprint) {
        if (footprintReset) this.sendJson(ws, { type: 'footprint-reset' });
        if (activityBuckets.length > 0) {
          this.sendJson(ws, { type: 'mbo-activity', buckets: activityBuckets, seq: ++this.seq });
        }
        for (const entry of footprintBars) {
          if (
            entry.rotationTicks !== client.footprint.rotationTicks ||
            entry.rotationMode !== client.footprint.rotationMode ||
            entry.minLegTicks !== client.footprint.minLegTicks ||
            entry.retracePct !== client.footprint.retracePct ||
            entry.source !== client.footprint.source
          ) {
            continue;
          }
          this.sendJson(ws, {
            type: 'footprint-bars',
            rotationTicks: entry.rotationTicks,
            rotationMode: entry.rotationMode,
            minLegTicks: entry.minLegTicks,
            retracePct: entry.retracePct,
            source: entry.source,
            bars: entry.bars,
            removedSeqs: entry.removedSeqs,
            seq: ++this.seq,
          });
        }
      }

      if (client.heatmap) {
        if (heatmapReset) {
          this.sendJson(ws, { type: 'heatmap-reset', seq: ++this.seq });
          this.sendHeatmapSnapshot(client);
        } else if (heatmapBuckets.length > 0) {
          for (let index = 0; index < heatmapBuckets.length; index += 100) {
            this.sendJson(ws, {
              type: 'heatmap-update',
              buckets: heatmapBuckets.slice(index, index + 100),
              seq: ++this.seq,
            });
          }
        }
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
