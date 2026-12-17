import type { Logger } from '../../logging.js';
import type { Bar } from '../../domain/types.js';
import { decodeTimeBar } from './decoder.js';
import type { ProtoObject } from './proto.js';

export interface HistoryPageRequest {
  symbol: string;
  exchange: string;
  periodSec: number;
  startIndex: number;
  finishIndex: number;
  userMaxCount: number;
  resumeBars: boolean;
}

export interface HistoryReplayOptions {
  pageLimit?: number;
  maxPages?: number;
  logger?: Logger;
  requestPage: (request: HistoryPageRequest) => Promise<ProtoObject[]>;
}

export interface HistoryReplayResult {
  bars: Bar[];
  complete: boolean;
  pages: number;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item));
}

export function isReplayTerminalFrame(raw: ProtoObject): boolean {
  const handlerCodes = stringArray(raw.rq_handler_rp_code);
  const rpCodes = stringArray(raw.rp_code);
  return handlerCodes.length === 0 && rpCodes.length > 0;
}

export function isReplayDataFrame(raw: ProtoObject): boolean {
  return !isReplayTerminalFrame(raw) && typeof raw.marker === 'number' && raw.marker > 0;
}

/**
 * A truncation notice closes a cut replay with a request_key, no data, and no
 * rp_code. Continue it with RequestResumeBars (210) using that key.
 */
export function isReplayTruncationNotice(raw: ProtoObject): boolean {
  const handlerCodes = stringArray(raw.rq_handler_rp_code);
  const rpCodes = stringArray(raw.rp_code);
  if (handlerCodes.length > 0 || rpCodes.length > 0) return false;
  if (typeof raw.request_key !== 'string' || raw.request_key.length === 0) return false;
  if (typeof raw.marker === 'number' && raw.marker > 0) return false;
  const tickTimes = Array.isArray(raw.data_bar_ssboe) ? raw.data_bar_ssboe : [];
  const fills = Array.isArray(raw.fill_id) ? raw.fill_id : [];
  return tickTimes.length === 0 && fills.length === 0;
}

export async function replayHistory(
  input: {
    symbol: string;
    exchange: string;
    periodSec: number;
    fromSec: number;
    toSec: number;
  },
  options: HistoryReplayOptions,
): Promise<HistoryReplayResult> {
  const pageLimit = Math.max(1, Math.floor(options.pageLimit ?? 10000));
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? 10));
  const logger = options.logger;

  if (!Number.isFinite(input.fromSec) || !Number.isFinite(input.toSec) || input.toSec <= input.fromSec) {
    return { bars: [], complete: true, pages: 0 };
  }

  const byTime = new Map<number, Bar>();
  let cursor = Math.floor(input.fromSec);
  const finish = Math.floor(input.toSec);
  let pages = 0;
  let complete = false;
  let lastNewestMarker: number | undefined;

  while (pages < maxPages) {
    const frames = await options.requestPage({
      symbol: input.symbol,
      exchange: input.exchange,
      periodSec: input.periodSec,
      startIndex: cursor,
      finishIndex: finish,
      userMaxCount: pageLimit,
      resumeBars: true,
    });
    pages += 1;

    let dataFrameCount = 0;
    let newestMarker: number | undefined;
    for (const frame of frames) {
      if (isReplayDataFrame(frame)) dataFrameCount += 1;
      let bar: Bar | null = null;
      try {
        bar = decodeTimeBar(frame, input.periodSec, 'rithmic-history');
      } catch (error) {
        logger?.warn('Skipping invalid historical bar frame', {
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (!bar) continue;
      const marker = bar.time + input.periodSec;
      byTime.set(bar.time, bar);
      if (newestMarker === undefined || marker > newestMarker) newestMarker = marker;
    }

    if (dataFrameCount < pageLimit) {
      complete = true;
      break;
    }

    if (newestMarker === undefined || newestMarker <= cursor) {
      complete = false;
      logger?.warn('Historical replay made no forward progress', { cursor, newestMarker, pages });
      break;
    }
    if (newestMarker >= finish) {
      complete = true;
      break;
    }
    if (lastNewestMarker !== undefined && newestMarker <= lastNewestMarker) {
      complete = false;
      logger?.warn('Historical replay stopped making progress across pages', { newestMarker, pages });
      break;
    }

    lastNewestMarker = newestMarker;
    cursor = newestMarker;
    if (pages >= maxPages) {
      complete = false;
      logger?.warn('Historical replay reached page cap', { pages, pageLimit, newestMarker, finish });
      break;
    }
  }

  const bars = [...byTime.keys()].sort((a, b) => a - b).map((time) => byTime.get(time) as Bar);
  return { bars, complete, pages };
}
