import fs from 'node:fs';
import path from 'node:path';
import protobuf from 'protobufjs';
import { findProjectRoot } from '../../paths.js';

export type ProtoObject = Record<string, any>;

let root: protobuf.Root | undefined;

export function getProtoRoot(): protobuf.Root {
  if (root) return root;
  const protoDir = path.join(findProjectRoot(), 'proto', 'rithmic');
  if (!fs.existsSync(protoDir)) {
    throw new Error(
      `Rithmic proto directory not found: ${protoDir}. Copy the official R|Protocol SDK .proto files into proto/rithmic/ (local-only, gitignored); see proto/rithmic/README.md.`,
    );
  }
  const files = fs
    .readdirSync(protoDir)
    .filter((name) => name.endsWith('.proto'))
    .sort()
    .map((name) => path.join(protoDir, name));
  if (files.length === 0) {
    throw new Error(
      `No .proto files found in ${protoDir}. Copy the official R|Protocol SDK .proto files into proto/rithmic/ (local-only, gitignored); see proto/rithmic/README.md.`,
    );
  }
  const loaded = new protobuf.Root();
  loaded.loadSync(files, { keepCase: true });
  loaded.resolveAll();
  root = loaded;
  return loaded;
}

export function getProtoType(typeName: string): protobuf.Type {
  const type = getProtoRoot().lookupType(typeName);
  if (!type) throw new Error(`Unknown protobuf type: ${typeName}`);
  return type;
}

export function encodeMessage(typeName: string, payload: ProtoObject): Buffer {
  const type = getProtoType(typeName);
  const verificationError = type.verify(payload);
  if (verificationError) {
    throw new Error(`Invalid ${typeName} payload: ${verificationError}`);
  }
  const message = type.fromObject(payload);
  return Buffer.from(type.encode(message).finish());
}

export function decodeMessage<T = ProtoObject>(typeName: string, buffer: Uint8Array): T {
  const type = getProtoType(typeName);
  const message = type.decode(buffer);
  return type.toObject(message, {
    longs: String,
    enums: Number,
    defaults: false,
    arrays: true,
  }) as T;
}

export const TYPE_BY_TEMPLATE: Readonly<Record<number, string>> = {
  // Shared / request templates (used by framing tests and diagnostics)
  10: 'RequestLogin',
  12: 'RequestLogout',
  14: 'RequestReferenceData',
  16: 'RequestRithmicSystemInfo',
  18: 'RequestHeartbeat',
  20: 'RequestRithmicSystemGatewayInfo',
  // Shared responses / unsolicited messages
  11: 'ResponseLogin',
  13: 'ResponseLogout',
  15: 'ResponseReferenceData',
  17: 'ResponseRithmicSystemInfo',
  19: 'ResponseHeartbeat',
  21: 'ResponseRithmicSystemGatewayInfo',
  75: 'Reject',
  77: 'ForcedLogout',
  // Market data
  100: 'RequestMarketDataUpdate',
  101: 'ResponseMarketDataUpdate',
  113: 'RequestFrontMonthContract',
  114: 'ResponseFrontMonthContract',
  115: 'RequestDepthByOrderSnapshot',
  116: 'ResponseDepthByOrderSnapshot',
  117: 'RequestDepthByOrderUpdates',
  118: 'ResponseDepthByOrderUpdates',
  119: 'RequestGetVolumeAtPrice',
  120: 'ResponseGetVolumeAtPrice',
  150: 'LastTrade',
  151: 'BestBidOffer',
  156: 'OrderBook',
  160: 'DepthByOrder',
  // History Plant
  200: 'RequestTimeBarUpdate',
  201: 'ResponseTimeBarUpdate',
  202: 'RequestTimeBarReplay',
  203: 'ResponseTimeBarReplay',
  206: 'RequestTickBarReplay',
  207: 'ResponseTickBarReplay',
  208: 'RequestVolumeProfileMinuteBars',
  209: 'ResponseVolumeProfileMinuteBars',
  210: 'RequestResumeBars',
  211: 'ResponseResumeBars',
  250: 'TimeBar',
};

export function decodeBaseTemplateId(buffer: Uint8Array): number {
  const base = getProtoType('Base').toObject(getProtoType('Base').decode(buffer), {
    longs: Number,
    enums: Number,
    defaults: false,
  }) as { template_id?: number };
  if (typeof base.template_id !== 'number' || !Number.isFinite(base.template_id)) {
    throw new Error('Frame is missing template_id');
  }
  return base.template_id;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

export function optionalSafeInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`${field} is not a safe integer: ${String(value)}`);
    return value;
  } else {
    const text = String(value).trim();
    if (!/^-?\d+$/.test(text)) throw new Error(`${field} is not an integer: ${String(value)}`);
    parsed = BigInt(text);
  }
  if (parsed > MAX_SAFE || parsed < MIN_SAFE) {
    throw new Error(`${field} exceeds JavaScript safe integer range: ${parsed.toString()}`);
  }
  return Number(parsed);
}

export function optionalFiniteNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${field} is not a finite number: ${String(value)}`);
  return parsed;
}
