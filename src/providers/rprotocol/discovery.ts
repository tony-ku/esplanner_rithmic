import WebSocket from 'ws';
import { decodeFrame, encodeFrame } from './framing.js';
import { buildSystemGatewayInfoPayload, buildSystemInfoPayload } from './messages.js';
import type { ProtoObject } from './proto.js';
import { assertRpSuccess } from './rp.js';

export interface DiscoveryOptions {
  wsUrl: string;
  ca?: Buffer;
  timeoutMs?: number;
}

async function ephemeralRequest(
  options: DiscoveryOptions,
  typeName: string,
  payload: ProtoObject,
  expectTemplateId: number,
): Promise<ProtoObject> {
  if (options.wsUrl.startsWith('wss://') && !options.ca) {
    throw new Error('CA certificate is required for wss:// discovery (TLS verification is never disabled)');
  }
  const timeoutMs = Math.max(100, options.timeoutMs ?? 10000);
  const wsOptions: WebSocket.ClientOptions = {
    handshakeTimeout: timeoutMs,
    perMessageDeflate: false,
  };
  if (options.wsUrl.startsWith('wss://')) {
    wsOptions.rejectUnauthorized = true;
    if (options.ca) wsOptions.ca = options.ca;
  }

  return new Promise<ProtoObject>((resolve, reject) => {
    const requestId = `discover-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const ws = new WebSocket(options.wsUrl, wsOptions);
    let settled = false;
    const finish = (error: Error | null, message?: ProtoObject) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1000, 'done');
      } catch {
        ws.terminate();
      }
      if (error) reject(error);
      else resolve(message ?? {});
    };
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${typeName} response`)), timeoutMs);

    ws.on('open', () => {
      try {
        const frame = encodeFrame(typeName, { ...payload, user_msg: [requestId] });
        ws.send(frame, { binary: true }, (error) => {
          if (error) finish(error);
        });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      try {
        const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        const frame = decodeFrame(buffer);
        if (frame.templateId === expectTemplateId && frame.message) {
          finish(null, frame.message);
        }
      } catch {
        // Ignore unrelated/unparseable frames during discovery.
      }
    });
    ws.on('error', (error) => finish(error));
    ws.on('close', (code, reason) => {
      if (!settled) {
        finish(new Error(`Connection closed before response (${code}${reason.length ? `: ${reason.toString()}` : ''})`));
      }
    });
  });
}

export async function discoverSystems(options: DiscoveryOptions): Promise<{
  systems: string[];
  hasAggregatedQuotes: boolean[];
}> {
  const message = await ephemeralRequest(
    options,
    'RequestRithmicSystemInfo',
    buildSystemInfoPayload(),
    17,
  );
  assertRpSuccess(message.rp_code, 'Rithmic system info request');
  const systems = Array.isArray(message.system_name) ? message.system_name.map(String) : [];
  const quotes = Array.isArray(message.has_aggregated_quotes) ? message.has_aggregated_quotes.map(Boolean) : [];
  return { systems, hasAggregatedQuotes: quotes };
}

export async function discoverGateways(
  options: DiscoveryOptions & { systemName: string },
): Promise<Array<{ name: string; uri: string }>> {
  const message = await ephemeralRequest(
    options,
    'RequestRithmicSystemGatewayInfo',
    buildSystemGatewayInfoPayload(options.systemName),
    21,
  );
  assertRpSuccess(message.rp_code, 'Rithmic system gateway info request');
  const names = Array.isArray(message.gateway_name) ? message.gateway_name.map(String) : [];
  const uris = Array.isArray(message.gateway_uri) ? message.gateway_uri.map(String) : [];
  const count = Math.max(names.length, uris.length);
  const result: Array<{ name: string; uri: string }> = [];
  for (let i = 0; i < count; i += 1) {
    result.push({ name: names[i] ?? `Gateway ${i + 1}`, uri: uris[i] ?? '' });
  }
  return result;
}
