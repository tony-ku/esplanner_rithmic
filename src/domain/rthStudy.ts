import type {
  FootprintMinute,
  RthOpenRegime,
  RthStudyIbLevels,
  RthStudyRange,
  RthStudyReferenceLevels,
  RthStudyTargetKey,
} from './types.js';

export const RTH_STUDY_TARGET_KEYS = [
  'ethOpen',
  'ethHigh',
  'ethLow',
  'ethMid',
  'ethPoc',
  'ethVah',
  'ethVal',
  'ibHigh',
  'ibLow',
  'ibMid',
  'ibHigh15x',
  'ibLow15x',
  'ibHigh2x',
  'ibLow2x',
  'prevRthOpen',
  'prevRthHigh',
  'prevRthLow',
  'prevRthClose',
  'prevRthMid',
  'prevRthPoc',
  'prevRthVah',
  'prevRthVal',
] as const satisfies readonly RthStudyTargetKey[];

export function emptyRthStudyTouched(): Record<RthStudyTargetKey, boolean> {
  return {
    ethOpen: false,
    ethHigh: false,
    ethLow: false,
    ethMid: false,
    ethPoc: false,
    ethVah: false,
    ethVal: false,
    ibHigh: false,
    ibLow: false,
    ibMid: false,
    ibHigh15x: false,
    ibLow15x: false,
    ibHigh2x: false,
    ibLow2x: false,
    prevRthOpen: false,
    prevRthHigh: false,
    prevRthLow: false,
    prevRthClose: false,
    prevRthMid: false,
    prevRthPoc: false,
    prevRthVah: false,
    prevRthVal: false,
  };
}

export function emptyRthStudyRange(): RthStudyRange {
  return {
    rthOpen: null,
    rthHigh: null,
    rthLow: null,
    postIbHigh: null,
    postIbLow: null,
  };
}

function positiveFinite(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Whole-RTH high/low/open plus the high/low strictly at/after the 09:30 CT IB
 * boundary. Only minute OHLC (with a cell-price fallback) is needed here.
 */
export function summarizeRthStudyRange(
  minutes: Iterable<FootprintMinute>,
  ibEndMs: number,
): RthStudyRange {
  const list = Array.from(minutes).filter(
    (minute) => minute && Number.isFinite(Number(minute.time)) && Number(minute.time) > 0,
  );
  list.sort((a, b) => Number(a.time) - Number(b.time));
  const ibBoundary = Number.isFinite(Number(ibEndMs)) ? Number(ibEndMs) : Number.POSITIVE_INFINITY;

  let open: number | null = null;
  let high: number | null = null;
  let low: number | null = null;
  let postHigh: number | null = null;
  let postLow: number | null = null;

  for (const minute of list) {
    let cellMin: number | null = null;
    let cellMax: number | null = null;
    if (Array.isArray(minute.levels)) {
      for (const cell of minute.levels) {
        if (!cell) continue;
        const price = positiveFinite(cell.price);
        if (price === null) continue;
        const cellVolume =
          Math.max(0, Number(cell.bidVolume) || 0) +
          Math.max(0, Number(cell.askVolume) || 0) +
          Math.max(0, Number(cell.neutralVolume) || 0);
        if (cellVolume <= 0) continue;
        if (cellMin === null || price < cellMin) cellMin = price;
        if (cellMax === null || price > cellMax) cellMax = price;
      }
    }
    const minuteOpen = positiveFinite(minute.open);
    const minuteHigh = positiveFinite(minute.high) ?? cellMax;
    const minuteLow = positiveFinite(minute.low) ?? cellMin;
    if (open === null && minuteOpen !== null) open = minuteOpen;
    if (minuteHigh !== null) high = high === null ? minuteHigh : Math.max(high, minuteHigh);
    if (minuteLow !== null) low = low === null ? minuteLow : Math.min(low, minuteLow);
    if (Math.floor(Number(minute.time)) * 1000 >= ibBoundary) {
      if (minuteHigh !== null) postHigh = postHigh === null ? minuteHigh : Math.max(postHigh, minuteHigh);
      if (minuteLow !== null) postLow = postLow === null ? minuteLow : Math.min(postLow, minuteLow);
    }
  }

  return {
    rthOpen: open,
    rthHigh: high,
    rthLow: low,
    postIbHigh: postHigh,
    postIbLow: postLow,
  };
}

export interface EvaluateRthStudyTouchesInput {
  eth: RthStudyReferenceLevels | null;
  ib: RthStudyIbLevels | null;
  prevRth: RthStudyReferenceLevels | null;
  range: RthStudyRange;
  tickSize?: number;
}

function toleranceFor(tickSize: number | undefined): number {
  const tick = Number(tickSize);
  return Number.isFinite(tick) && tick > 0 ? Math.max(1e-9, tick * 1e-6) : 1e-6;
}

/**
 * RTH-only touch evaluation. Upper targets are hit when range high reaches or
 * exceeds the level; lower targets are hit when range low reaches or falls
 * below it; mid/VPOC targets require the range to trade through the level.
 * IB-family targets use the post-09:30 range only.
 */
export function evaluateRthStudyTouches(input: EvaluateRthStudyTouchesInput): Record<RthStudyTargetKey, boolean> {
  const eps = toleranceFor(input.tickSize);
  const { eth, ib, prevRth, range } = input;
  const touched = emptyRthStudyTouched();

  const upperHit = (level: number | null | undefined, rangeHigh: number | null): boolean =>
    level !== null && level !== undefined && Number.isFinite(Number(level)) &&
    rangeHigh !== null && rangeHigh >= Number(level) - eps;
  const lowerHit = (level: number | null | undefined, rangeLow: number | null): boolean =>
    level !== null && level !== undefined && Number.isFinite(Number(level)) &&
    rangeLow !== null && rangeLow <= Number(level) + eps;
  const midHit = (
    level: number | null | undefined,
    rangeLow: number | null,
    rangeHigh: number | null,
  ): boolean =>
    level !== null && level !== undefined && Number.isFinite(Number(level)) &&
    rangeLow !== null && rangeHigh !== null &&
    rangeLow <= Number(level) + eps && rangeHigh >= Number(level) - eps;

  touched.ethOpen = midHit(eth?.open, range.rthLow, range.rthHigh);
  touched.ethHigh = upperHit(eth?.high, range.rthHigh);
  touched.ethLow = lowerHit(eth?.low, range.rthLow);
  touched.ethMid = midHit(eth?.mid, range.rthLow, range.rthHigh);
  touched.ethPoc = midHit(eth?.poc, range.rthLow, range.rthHigh);
  touched.ethVah = upperHit(eth?.vah, range.rthHigh);
  touched.ethVal = lowerHit(eth?.val, range.rthLow);

  touched.ibHigh = upperHit(ib?.high, range.postIbHigh);
  touched.ibLow = lowerHit(ib?.low, range.postIbLow);
  touched.ibMid = midHit(ib?.mid, range.postIbLow, range.postIbHigh);
  touched.ibHigh15x = upperHit(ib?.high15x, range.postIbHigh);
  touched.ibLow15x = lowerHit(ib?.low15x, range.postIbLow);
  touched.ibHigh2x = upperHit(ib?.high2x, range.postIbHigh);
  touched.ibLow2x = lowerHit(ib?.low2x, range.postIbLow);

  touched.prevRthOpen = midHit(prevRth?.open, range.rthLow, range.rthHigh);
  touched.prevRthHigh = upperHit(prevRth?.high, range.rthHigh);
  touched.prevRthLow = lowerHit(prevRth?.low, range.rthLow);
  touched.prevRthClose = midHit(prevRth?.close, range.rthLow, range.rthHigh);
  touched.prevRthMid = midHit(prevRth?.mid, range.rthLow, range.rthHigh);
  touched.prevRthPoc = midHit(prevRth?.poc, range.rthLow, range.rthHigh);
  touched.prevRthVah = upperHit(prevRth?.vah, range.rthHigh);
  touched.prevRthVal = lowerHit(prevRth?.val, range.rthLow);

  return touched;
}

/**
 * Section 2 open-regime derivation from the first RTH trade and the previous
 * RTH session's high/low/VAH/VAL.
 */
export function computeRthOpenRegime(
  rthOpen: number | null,
  prevRth: RthStudyReferenceLevels | null,
  tickSize?: number,
): RthOpenRegime | null {
  if (rthOpen === null || !Number.isFinite(Number(rthOpen)) || !prevRth) return null;
  const { high, low, vah, val } = prevRth;
  if (high === null || low === null) return null;
  const eps = toleranceFor(tickSize);
  const open = Number(rthOpen);
  if (open > high + eps) return 'gap_up';
  if (open < low - eps) return 'gap_down';
  if (vah === null || val === null) return null;
  if (open >= val - eps && open <= vah + eps) return 'in_value';
  return 'out_value';
}
