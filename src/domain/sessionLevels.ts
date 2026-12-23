import { decimalsForTickSize, priceToTicks, ticksToPrice } from './price.js';
import type { FootprintMinute, RthVwapPoint } from './types.js';

export interface SummarizeSessionMinutesOptions {
  /** Inclusive IB window start (UTC epoch ms). */
  ibStartMs?: number;
  /** Exclusive IB window end (UTC epoch ms). */
  ibEndMs?: number;
  /** Build cumulative day-session VWAP points at minute resolution. */
  buildVwapPoints?: boolean;
}

export interface SessionMinutesSummary {
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  /** Traded volume (cells when present, otherwise the minute volume field). */
  volume: number;
  /** Volume with a known trade price, used as the VWAP denominator. */
  pricedVolume: number;
  /** Sum of price * volume across known-price volume. */
  notional: number;
  vwap: number | null;
  poc: number | null;
  ibh: number | null;
  ibl: number | null;
  vwapPoints: RthVwapPoint[];
}

function positiveFinite(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Summarize canonical minute data for one ETH or RTH session.
 * High/low/open/close come from minute OHLC (with cell prices as a fallback),
 * while VWAP and POC use actual traded volume at each price. POC ties follow
 * the profile engine convention: nearest to session VWAP, then lower price.
 */
export function summarizeSessionMinutes(
  minutes: Iterable<FootprintMinute>,
  tickSize: number,
  options: SummarizeSessionMinutesOptions = {},
): SessionMinutesSummary {
  const list = Array.from(minutes).filter(
    (minute) => minute && Number.isFinite(Number(minute.time)) && Number(minute.time) > 0,
  );
  list.sort((a, b) => Number(a.time) - Number(b.time));

  const precision = decimalsForTickSize(tickSize);
  const tickVolumes = new Map<number, number>();
  const ibStartMs = Number.isFinite(options.ibStartMs) ? Number(options.ibStartMs) : null;
  const ibEndMs = Number.isFinite(options.ibEndMs) ? Number(options.ibEndMs) : null;

  let open: number | null = null;
  let high: number | null = null;
  let low: number | null = null;
  let close: number | null = null;
  let volume = 0;
  let pricedVolume = 0;
  let notional = 0;
  let ibh: number | null = null;
  let ibl: number | null = null;
  const vwapPoints: RthVwapPoint[] = [];

  for (const minute of list) {
    let minutePricedVolume = 0;
    let minuteNotional = 0;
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
        const tick = priceToTicks(price, tickSize);
        tickVolumes.set(tick, (tickVolumes.get(tick) ?? 0) + cellVolume);
        minutePricedVolume += cellVolume;
        minuteNotional += price * cellVolume;
        if (cellMin === null || price < cellMin) cellMin = price;
        if (cellMax === null || price > cellMax) cellMax = price;
      }
    }

    const minuteOpen = positiveFinite(minute.open);
    const minuteHigh = positiveFinite(minute.high);
    const minuteLow = positiveFinite(minute.low);
    const minuteClose = positiveFinite(minute.close);
    const effectiveHigh = minuteHigh !== null ? (cellMax !== null ? Math.max(minuteHigh, cellMax) : minuteHigh) : cellMax;
    const effectiveLow = minuteLow !== null ? (cellMin !== null ? Math.min(minuteLow, cellMin) : minuteLow) : cellMin;

    if (open === null && minuteOpen !== null) open = minuteOpen;
    if (effectiveHigh !== null) high = high === null ? effectiveHigh : Math.max(high, effectiveHigh);
    if (effectiveLow !== null) low = low === null ? effectiveLow : Math.min(low, effectiveLow);
    if (minuteClose !== null) close = minuteClose;

    const reportedVolume = Number(minute.volume);
    volume +=
      minutePricedVolume > 0
        ? minutePricedVolume
        : Number.isFinite(reportedVolume) && reportedVolume > 0
          ? reportedVolume
          : 0;

    pricedVolume += minutePricedVolume;
    notional += minuteNotional;

    if (options.buildVwapPoints && minutePricedVolume > 0 && pricedVolume > 0) {
      vwapPoints.push({
        time: Math.floor(Number(minute.time)),
        value: notional / pricedVolume,
      });
    }

    if (ibStartMs !== null && ibEndMs !== null) {
      const timeMs = Math.floor(Number(minute.time)) * 1000;
      if (timeMs >= ibStartMs && timeMs < ibEndMs) {
        if (effectiveHigh !== null) ibh = ibh === null ? effectiveHigh : Math.max(ibh, effectiveHigh);
        if (effectiveLow !== null) ibl = ibl === null ? effectiveLow : Math.min(ibl, effectiveLow);
      }
    }
  }

  const vwap = pricedVolume > 0 ? notional / pricedVolume : null;
  let poc: number | null = null;
  let maxVolume = 0;
  for (const volumeAtTick of tickVolumes.values()) {
    if (volumeAtTick > maxVolume) maxVolume = volumeAtTick;
  }
  if (maxVolume > 0) {
    let pocTick: number | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    const reference = vwap ?? 0;
    for (const [tick, tickVolume] of tickVolumes) {
      if (tickVolume !== maxVolume) continue;
      const price = ticksToPrice(tick, tickSize, precision);
      const distance = Math.abs(price - reference);
      if (pocTick === null || distance < bestDistance || (distance === bestDistance && tick < pocTick)) {
        pocTick = tick;
        bestDistance = distance;
      }
    }
    if (pocTick !== null) poc = ticksToPrice(pocTick, tickSize, precision);
  }

  return {
    open,
    high,
    low,
    close,
    volume,
    pricedVolume,
    notional,
    vwap,
    poc,
    ibh,
    ibl,
    vwapPoints,
  };
}
