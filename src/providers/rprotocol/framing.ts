import {
  TYPE_BY_TEMPLATE,
  decodeBaseTemplateId,
  decodeMessage,
  encodeMessage,
  type ProtoObject,
} from './proto.js';

export interface DecodedFrame {
  templateId: number;
  typeName?: string;
  message?: ProtoObject;
  raw: Buffer;
}

/**
 * Official R|Protocol API 0.81+ payload format (template 5.55 / package 0.91):
 * one WebSocket binary message = one raw serialized protobuf message.
 * There is NO 4-byte length prefix.
 */
export function encodeFrame(typeName: string, payload: ProtoObject): Buffer {
  return encodeMessage(typeName, payload);
}

export function decodeFrame(raw: Buffer): DecodedFrame {
  const templateId = decodeBaseTemplateId(raw);
  const typeName = TYPE_BY_TEMPLATE[templateId];
  if (!typeName) return { templateId, raw };
  const message = decodeMessage(typeName, raw);
  return { templateId, typeName, message, raw };
}
