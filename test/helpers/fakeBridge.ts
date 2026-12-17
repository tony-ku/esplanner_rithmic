import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';

export interface FakeBarsResponse {
  status?: number;
  bars?: any[];
  complete?: boolean;
  pages?: number;
}

export interface FakeBridgeOptions {
  token?: string;
  pluginConnected?: boolean;
  bars?: FakeBarsResponse | ((query: Record<string, string>) => FakeBarsResponse);
  instrument?: Record<string, any>;
  snapshot?: {
    lastTrade?: Record<string, any>;
    quote?: Record<string, any>;
    book?: Record<string, any>;
  };
  onSubscribe?: (bridge: FakeBridge, message: Record<string, any>) => void;
}

export class FakeBridge {
  private server?: http.Server;
  private wss?: WebSocketServer;
  private clients = new Set<WebSocket>();
  private readonly token: string;
  pluginConnected: boolean;
  readonly healthRequests: Array<Record<string, string | string[] | undefined>> = [];
  readonly barsRequests: Array<Record<string, string | string[] | undefined>> = [];
  readonly subscribeMessages: Array<Record<string, any>> = [];
  port = 0;

  constructor(private readonly options: FakeBridgeOptions = {}) {
    this.token = options.token ?? 'bridge-test-token';
    this.pluginConnected = options.pluginConnected ?? true;
  }

  get httpUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get wsUrl(): string {
    return `ws://127.0.0.1:${this.port}/v1/stream`;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => this.handleHttp(req, res));
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

    this.server.on('upgrade', (req, socket, head) => {
      if (req.url !== '/v1/stream' || req.headers.authorization !== `Bearer ${this.token}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss?.handleUpgrade(req, socket, head, (ws) => {
        this.wss?.emit('connection', ws, req);
      });
    });

    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      ws.on('close', () => this.clients.delete(ws));
      ws.on('error', () => this.clients.delete(ws));
      ws.on('message', (data) => {
        let message: Record<string, any>;
        try {
          message = JSON.parse(String(data)) as Record<string, any>;
        } catch {
          return;
        }
        if (message.type === 'subscribe') {
          this.subscribeMessages.push(message);
          this.send({
            type: 'instrument',
            instrument: this.options.instrument ?? defaultInstrument(),
          });
          const snapshot = this.options.snapshot ?? defaultSnapshot();
          this.send({ type: 'snapshot', ...snapshot });
          this.options.onSubscribe?.(this, message);
        } else if (message.type === 'unsubscribe') {
          // no-op for the fake
        }
      });
      this.send({ type: 'hello', protocol: 1, source: 'plugin', version: 'test-1' }, ws);
    });

    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    for (const client of this.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    await new Promise<void>((resolve) => {
      this.wss?.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  push(payload: Record<string, any>): boolean {
    return this.send(payload);
  }

  dropClients(): void {
    for (const client of [...this.clients]) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
  }

  private send(payload: Record<string, any>, only?: WebSocket): boolean {
    const targets = only ? [only] : [...this.clients];
    let sent = false;
    for (const ws of targets) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      ws.send(JSON.stringify(payload));
      sent = true;
    }
    return sent;
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      this.healthRequests.push(Object.fromEntries(url.searchParams.entries()));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          protocol: 1,
          version: 'test-1',
          pluginConnected: this.pluginConnected,
          traderProDetected: this.pluginConnected,
          source: 'plugin',
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/bars') {
      const query = Object.fromEntries(url.searchParams.entries());
      this.barsRequests.push(query);
      const configured =
        typeof this.options.bars === 'function' ? this.options.bars(query) : this.options.bars;
      const status = configured?.status ?? 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      if (status !== 200) {
        res.end(JSON.stringify({ error: 'bars failed' }));
        return;
      }
      res.end(
        JSON.stringify({
          bars: configured?.bars ?? [],
          complete: configured?.complete ?? true,
          pages: configured?.pages ?? 1,
        }),
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  }
}

function defaultInstrument(): Record<string, any> {
  return {
    symbol: 'ESH7',
    exchange: 'CME',
    displaySymbol: 'ESH7',
    description: 'E-mini S&P 500',
    currency: 'USD',
    tickSize: 0.25,
    tickValue: 12.5,
    pricePrecision: 2,
    expirationDate: '20270319',
  };
}

function defaultSnapshot(): Record<string, any> {
  const now = Date.now();
  return {
    lastTrade: {
      seq: 1,
      symbol: 'ESH7',
      exchange: 'CME',
      price: 7002,
      size: 1,
      aggressor: 'buy',
      eventTimeMs: now,
      gatewayTimeMs: now,
      cumulativeVolume: 1500,
      netChange: 5.5,
      percentChange: 0.08,
      vwap: 7001.25,
    },
    quote: {
      symbol: 'ESH7',
      exchange: 'CME',
      bid: { price: 7002, size: 5, orders: 2 },
      ask: { price: 7002.25, size: 4, orders: 1 },
      leanPrice: 7002.1,
      timeMs: now,
    },
    book: {
      symbol: 'ESH7',
      exchange: 'CME',
      bids: [
        { price: 7002, size: 5, orders: 2, implicitSize: 0 },
        { price: 7001.75, size: 3, orders: 1, implicitSize: 0 },
      ],
      asks: [
        { price: 7002.25, size: 4, orders: 1, implicitSize: 0 },
        { price: 7002.5, size: 6, orders: 2, implicitSize: 0 },
      ],
      timeMs: now,
      state: 'synced',
      updateType: 3,
    },
  };
}
