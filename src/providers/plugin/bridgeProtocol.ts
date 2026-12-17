/**
 * Local R|API+ bridge contract, version 1.
 * The Node PluginBridgeProvider and the Windows R|API+ bridge share these routes/messages.
 */
export const BRIDGE_PROTOCOL_VERSION = 1;

export const BRIDGE_ROUTES = {
  HEALTH: '/health',
  SNAPSHOT: '/v1/snapshot',
  BARS: '/v1/bars',
  STREAM: '/v1/stream',
} as const;

export const BRIDGE_WS_MESSAGES = {
  // Client -> bridge
  SUBSCRIBE: 'subscribe',
  UNSUBSCRIBE: 'unsubscribe',
  // Bridge -> client
  HELLO: 'hello',
  INSTRUMENT: 'instrument',
  SNAPSHOT: 'snapshot',
  TRADE: 'trade',
  QUOTE: 'quote',
  BOOK: 'book',
  OFFICIAL_BAR: 'officialBar',
  STATUS: 'status',
  ERROR: 'error',
} as const;

export interface BridgeHelloMessage {
  type: 'hello';
  protocol: number;
  source: 'plugin';
  version?: string;
}

export interface BridgeHealthResponse {
  ok: boolean;
  protocol?: number;
  version?: string;
  pluginConnected: boolean;
  traderProDetected?: boolean;
  source: 'plugin';
}

export interface BridgeSubscribeMessage {
  type: 'subscribe' | 'unsubscribe';
  symbol: string;
  exchange: string;
  periodSec?: number;
}
