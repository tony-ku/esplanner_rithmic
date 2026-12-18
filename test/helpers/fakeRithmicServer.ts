import { WebSocketServer, WebSocket } from 'ws';
import { decodeFrame, encodeFrame } from '../../src/providers/rprotocol/framing.js';
import type { ProtoObject } from '../../src/providers/rprotocol/proto.js';

const OUTBOUND_TEMPLATE_ID: Record<string, number> = {
  ResponseLogin: 11,
  ResponseLogout: 13,
  ResponseReferenceData: 15,
  ResponseRithmicSystemInfo: 17,
  ResponseHeartbeat: 19,
  ResponseRithmicSystemGatewayInfo: 21,
  ResponseMarketDataUpdate: 101,
  ResponseFrontMonthContract: 114,
  ResponseDepthByOrderSnapshot: 116,
  ResponseDepthByOrderUpdates: 118,
  LastTrade: 150,
  BestBidOffer: 151,
  OrderBook: 156,
  DepthByOrder: 160,
  ResponseTimeBarUpdate: 201,
  ResponseTimeBarReplay: 203,
  ResponseTickBarReplay: 207,
  ResponseVolumeProfileMinuteBars: 209,
  ResponseResumeBars: 211,
  ResponseGetVolumeAtPrice: 120,
  TimeBar: 250,
};

export interface FakeConnectionInfo {
  infraType?: number;
  loggedIn: boolean;
  subscriptions: Array<{ request: number; update_bits: number; symbol: string; exchange: string }>;
  timeBarRequests: Array<{ request: number; symbol: string; exchange: string }>;
}

export interface FakeRithmicOptions {
  heartbeatIntervalSec?: number;
  loginRpCode?: string[];
  tradingSymbol?: string;
  exchange?: string;
  historyFrames?: (request: ProtoObject, requestId: string) => ProtoObject[];
  volumeProfileFrames?: (request: ProtoObject, requestId: string) => ProtoObject[];
  tickReplayFrames?: (request: ProtoObject, requestId: string) => ProtoObject[];
  resumeRpCode?: string[];
  onResume?: (requestKey: string, resumeUserMsg: string) => void;
  onSubscribe?: (info: FakeConnectionInfo, message: ProtoObject) => void;
  mboSubscribeRpCode?: string[];
  dboSnapshotFrames?: (request: ProtoObject, requestId: string) => ProtoObject[];
  onMboSubscribe?: (info: FakeConnectionInfo, message: ProtoObject) => void;
}

export interface ReceivedMessage {
  templateId: number;
  typeName?: string;
  message?: ProtoObject;
  info: FakeConnectionInfo;
}

export class FakeRithmicServer {
  private wss?: WebSocketServer;
  private readonly connections = new Set<{ ws: WebSocket; info: FakeConnectionInfo }>();
  private ticker?: { ws: WebSocket; info: FakeConnectionInfo };
  private history?: { ws: WebSocket; info: FakeConnectionInfo };
  port = 0;
  readonly received: ReceivedMessage[] = [];
  readonly templateCounts: Record<number, number> = {};
  loginAttempts = 0;

  constructor(private readonly options: FakeRithmicOptions = {}) {}

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  get tickerInfo(): FakeConnectionInfo | undefined {
    return this.ticker?.info;
  }

  get historyInfo(): FakeConnectionInfo | undefined {
    return this.history?.info;
  }

  async start(): Promise<void> {
    this.wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
    await new Promise<void>((resolve, reject) => {
      this.wss?.once('listening', () => resolve());
      this.wss?.once('error', reject);
    });
    const address = this.wss.address();
    if (typeof address === 'string' || !address) throw new Error('Fake server has no TCP port');
    this.port = address.port;
    this.wss.on('connection', (ws) => this.handleConnection(ws));
  }

  async close(): Promise<void> {
    for (const { ws } of this.connections) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    this.ticker = undefined;
    this.history = undefined;
    await new Promise<void>((resolve) => {
      if (!this.wss) {
        resolve();
        return;
      }
      this.wss.close(() => resolve());
    });
    this.wss = undefined;
  }

  dropPlant(which: 'ticker' | 'history'): void {
    const entry = which === 'ticker' ? this.ticker : this.history;
    try {
      entry?.ws.terminate();
    } catch {
      // ignore
    }
  }

  sendTo(which: 'ticker' | 'history', typeName: string, payload: ProtoObject): boolean {
    const entry = which === 'ticker' ? this.ticker : this.history;
    if (!entry || entry.ws.readyState !== WebSocket.OPEN) return false;
    this.sendTyped(entry.ws, typeName, payload);
    return true;
  }

  pushTicker(typeName: string, payload: ProtoObject): boolean {
    return this.sendTo('ticker', typeName, payload);
  }

  pushHistory(typeName: string, payload: ProtoObject): boolean {
    return this.sendTo('history', typeName, payload);
  }

  private handleConnection(ws: WebSocket): void {
    const info: FakeConnectionInfo = {
      infraType: undefined,
      loggedIn: false,
      subscriptions: [],
      timeBarRequests: [],
    };
    const entry = { ws, info };
    this.connections.add(entry);

    ws.on('message', (data) => {
      const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      let frame;
      try {
        frame = decodeFrame(buffer);
      } catch {
        return;
      }
      const message = frame.message;
      if (!message) return;
      this.templateCounts[frame.templateId] = (this.templateCounts[frame.templateId] ?? 0) + 1;
      this.received.push({ templateId: frame.templateId, typeName: frame.typeName, message, info });
      this.handleClientMessage(entry, frame.templateId, message);
    });

    ws.on('close', () => {
      this.connections.delete(entry);
      if (this.ticker === entry) this.ticker = undefined;
      if (this.history === entry) this.history = undefined;
    });
    ws.on('error', () => {
      // ignore
    });
  }

  private handleClientMessage(
    entry: { ws: WebSocket; info: FakeConnectionInfo },
    templateId: number,
    message: ProtoObject,
  ): void {
    const requestId = Array.isArray(message.user_msg) && message.user_msg.length > 0 ? String(message.user_msg[0]) : undefined;

    if (templateId === 10) {
      this.loginAttempts += 1;
      if (this.options.loginRpCode) {
        this.sendTyped(entry.ws, 'ResponseLogin', {
          user_msg: requestId ? [requestId] : [],
          rp_code: this.options.loginRpCode,
        });
        return;
      }
      entry.info.infraType = message.infra_type;
      entry.info.loggedIn = true;
      if (message.infra_type === 1) this.ticker = entry;
      if (message.infra_type === 3) this.history = entry;
      this.sendTyped(entry.ws, 'ResponseLogin', {
        user_msg: requestId ? [requestId] : [],
        rp_code: ['0'],
        template_version: '5.55',
        heartbeat_interval: this.options.heartbeatIntervalSec ?? 30,
        fcm_id: 'TEST',
        ib_id: 'TEST',
        unique_user_id: 'fake-user',
      });
      return;
    }

    if (templateId === 16) {
      this.sendTyped(entry.ws, 'ResponseRithmicSystemInfo', {
        user_msg: requestId ? [requestId] : [],
        rp_code: ['0'],
        system_name: ['Rithmic Test', 'Rithmic Paper Trading'],
        has_aggregated_quotes: [true, false],
      });
      return;
    }

    if (templateId === 20) {
      this.sendTyped(entry.ws, 'ResponseRithmicSystemGatewayInfo', {
        user_msg: requestId ? [requestId] : [],
        rp_code: ['0'],
        system_name: String(message.system_name ?? ''),
        gateway_name: ['Chicago Area', 'Aurora'],
        gateway_uri: ['wss://chicago.example:443', 'wss://aurora.example:443'],
      });
      return;
    }

    if (templateId === 14) {
      const symbol = typeof message.symbol === 'string' ? message.symbol : 'ESH7';
      const exchange = typeof message.exchange === 'string' ? message.exchange : (this.options.exchange ?? 'CME');
      this.sendTyped(entry.ws, 'ResponseReferenceData', {
        user_msg: requestId ? [requestId] : [],
        rp_code: ['0'],
        presence_bits: 0xffff,
        symbol,
        exchange,
        trading_symbol: this.options.tradingSymbol ?? symbol,
        trading_exchange: exchange,
        symbol_name: 'E-mini S&P 500',
        currency: 'USD',
        expiration_date: '20270319',
        tick_size_type: 'standard',
        price_display_format: 'decimal',
        min_qprice_change: 0.25,
        min_qprice_change_precision: 2,
        single_point_value: 50,
      });
      return;
    }

    if (templateId === 113) {
      const root = typeof message.symbol === 'string' ? message.symbol : 'ES';
      const exchange = typeof message.exchange === 'string' ? message.exchange : (this.options.exchange ?? 'CME');
      this.sendTyped(entry.ws, 'ResponseFrontMonthContract', {
        user_msg: requestId ? [requestId] : [],
        rp_code: ['0'],
        symbol: root,
        exchange,
        is_front_month_symbol: true,
        trading_symbol: this.options.tradingSymbol ?? 'ESZ6',
        trading_exchange: exchange,
      });
      return;
    }

    if (templateId === 100) {
      entry.info.subscriptions.push({
        request: Number(message.request),
        update_bits: Number(message.update_bits),
        symbol: String(message.symbol ?? ''),
        exchange: String(message.exchange ?? ''),
      });
      this.sendTyped(entry.ws, 'ResponseMarketDataUpdate', {
        user_msg: requestId ? [requestId] : [],
        rp_code: ['0'],
      });
      if (Number(message.request) === 1) {
        this.options.onSubscribe?.(entry.info, message);
      }
      return;
    }

    if (templateId === 117) {
      this.sendTyped(entry.ws, 'ResponseDepthByOrderUpdates', {
        user_msg: requestId ? [requestId] : [],
        rp_code: this.options.mboSubscribeRpCode ?? ['0'],
      });
      if (Number(message.request) === 1) this.options.onMboSubscribe?.(entry.info, message);
      return;
    }

    if (templateId === 115) {
      const id = requestId ?? 'dbo-snapshot';
      const frames =
        this.options.dboSnapshotFrames?.(message, id) ?? [
          { rq_handler_rp_code: [], rp_code: ['0'] },
        ];
      for (const frame of frames) {
        this.sendTyped(entry.ws, 'ResponseDepthByOrderSnapshot', {
          ...frame,
          template_id: 116,
          user_msg: frame.user_msg ?? [id],
        });
      }
      return;
    }

    if (templateId === 18) {
      this.sendTyped(entry.ws, 'ResponseHeartbeat', {
        user_msg: requestId ? [requestId] : [],
        rp_code: ['0'],
        ssboe: Math.floor(Date.now() / 1000),
        usecs: 0,
      });
      return;
    }

    if (templateId === 12) {
      this.sendTyped(entry.ws, 'ResponseLogout', {
        user_msg: requestId ? [requestId] : [],
        rp_code: ['0'],
      });
      return;
    }

    if (templateId === 200) {
      entry.info.timeBarRequests.push({
        request: Number(message.request),
        symbol: String(message.symbol ?? ''),
        exchange: String(message.exchange ?? ''),
      });
      this.sendTyped(entry.ws, 'ResponseTimeBarUpdate', {
        user_msg: requestId ? [requestId] : [],
        rp_code: ['0'],
      });
      return;
    }

    if (templateId === 202) {
      const id = requestId ?? 'history';
      const frames =
        this.options.historyFrames?.(message, id) ?? [
          { rq_handler_rp_code: [], rp_code: ['0'] },
        ];
      for (const frame of frames) {
        this.sendTyped(entry.ws, 'ResponseTimeBarReplay', {
          ...frame,
          template_id: 203,
          user_msg: frame.user_msg ?? [id],
        });
      }
      return;
    }

    if (templateId === 208) {
      const id = requestId ?? 'profile';
      const frames =
        this.options.volumeProfileFrames?.(message, id) ?? [
          { rq_handler_rp_code: [], rp_code: ['0'] },
        ];
      for (const frame of frames) {
        this.sendTyped(entry.ws, 'ResponseVolumeProfileMinuteBars', {
          ...frame,
          template_id: 209,
          user_msg: frame.user_msg ?? [id],
        });
      }
      return;
    }

    if (templateId === 206) {
      const id = requestId ?? 'ticks';
      const frames =
        this.options.tickReplayFrames?.(message, id) ?? [
          { rq_handler_rp_code: [], rp_code: ['0'] },
        ];
      for (const frame of frames) {
        this.sendTyped(entry.ws, 'ResponseTickBarReplay', {
          ...frame,
          template_id: 207,
          user_msg: frame.user_msg ?? [id],
        });
      }
      return;
    }

    if (templateId === 210) {
      const key = String(message.request_key ?? '');
      const id = requestId ?? 'resume';
      this.sendTyped(entry.ws, 'ResponseResumeBars', {
        user_msg: [id],
        rp_code: this.options.resumeRpCode ?? ['0'],
      });
      this.options.onResume?.(key, id);
    }
  }

  private sendTyped(ws: WebSocket, typeName: string, payload: ProtoObject): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const templateId = payload.template_id ?? OUTBOUND_TEMPLATE_ID[typeName];
    if (!templateId) throw new Error(`No template id for ${typeName}`);
    ws.send(encodeFrame(typeName, { ...payload, template_id: templateId }), {
      binary: true,
    });
  }
}

export function frameId(nowSec: number): string {
  return String(nowSec);
}
