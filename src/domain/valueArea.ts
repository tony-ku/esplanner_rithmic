import { decimalsForTickSize, priceToTicks, ticksToPrice } from './price.js';
import type {
  Aggressor,
  FootprintMinute,
  FootprintPriceCell,
  PreviousValueAreaSnapshot,
  ProfileSessionKind,
  ValueAreaBucket,
  ValueAreaLevel,
  ValueAreaSessionProfile,
  ValueAreaSnapshot,
  ValueAreaSource,
  ValueAreaVpocStep,
} from './types.js';

export const VALUE_AREA_TIME_ZONE = 'America/Chicago';
export const RTH_START_HOUR = 8;
export const RTH_START_MINUTE = 30;
export const RTH_END_HOUR = 16;
export const RTH_END_MINUTE = 0;
export const EVENING_START_HOUR = 17;
export const EVENING_START_MINUTE = 0;
export const EVENING_END_HOUR = 8;
export const EVENING_END_MINUTE = 30;
export const DEFAULT_VALUE_AREA_PERCENT = 0.7;

const RTH_START_MINUTES = RTH_START_HOUR * 60 + RTH_START_MINUTE;
const RTH_END_MINUTES = RTH_END_HOUR * 60 + RTH_END_MINUTE;
const EVENING_START_MINUTES = EVENING_START_HOUR * 60 + EVENING_START_MINUTE;

const ctPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: VALUE_AREA_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

interface CtDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

function ctParts(epochMs: number): CtDateParts {
  const parts = ctPartsFormatter.formatToParts(new Date(epochMs));
  const get = (type: string): number => {
    const found = parts.find((part) => part.type === type);
    return found ? Number.parseInt(found.value, 10) : 0;
  };
  const hour = get('hour');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: hour === 24 ? 0 : hour,
    minute: get('minute'),
    second: get('second'),
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function dateKey(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function addCalendarDays(date: CalendarDate, delta: number): CalendarDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + delta));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function weekdayOf(date: CalendarDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

/** Convert a CT wall-clock date/time to UTC epoch milliseconds (DST-safe). */
export function ctWallTimeToEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetAsUtc;
  for (let i = 0; i < 4; i += 1) {
    const parts = ctParts(guess);
    const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, 0);
    const offsetMs = localAsUtc - guess;
    const next = targetAsUtc - offsetMs;
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

export interface SessionWindow {
  kind: ProfileSessionKind;
  /** CT calendar date on which the session starts. */
  sessionDate: string;
  sessionKey: string;
  sessionStartMs: number;
  sessionEndMs: number;
}

export interface MarketSessionContext {
  /** The currently accumulating RTH/evening session, or null during breaks/weekends. */
  active: SessionWindow | null;
  /** The most recently completed session before the active session (or before now). */
  previous: SessionWindow | null;
  /** Next session boundary: active end when accumulating, otherwise next session start. */
  nextBoundaryMs: number;
}

function makeRthWindow(date: CalendarDate): SessionWindow {
  const sessionDate = dateKey(date.year, date.month, date.day);
  const sessionStartMs = ctWallTimeToEpochMs(date.year, date.month, date.day, RTH_START_HOUR, RTH_START_MINUTE);
  const sessionEndMs = ctWallTimeToEpochMs(date.year, date.month, date.day, RTH_END_HOUR, RTH_END_MINUTE);
  return {
    kind: 'rth',
    sessionDate,
    sessionKey: `rth:${sessionDate}`,
    sessionStartMs,
    sessionEndMs,
  };
}

/** Evening session starts at 17:00 CT on `date` (Sun-Thu) and ends 08:30 CT next day. */
function makeEveningWindow(date: CalendarDate): SessionWindow {
  const sessionDate = dateKey(date.year, date.month, date.day);
  const endDate = addCalendarDays(date, 1);
  const sessionStartMs = ctWallTimeToEpochMs(
    date.year,
    date.month,
    date.day,
    EVENING_START_HOUR,
    EVENING_START_MINUTE,
  );
  const sessionEndMs = ctWallTimeToEpochMs(
    endDate.year,
    endDate.month,
    endDate.day,
    EVENING_END_HOUR,
    EVENING_END_MINUTE,
  );
  return {
    kind: 'evening',
    sessionDate,
    sessionKey: `evening:${sessionDate}`,
    sessionStartMs,
    sessionEndMs,
  };
}

function previousRthForEveningStart(eveningStart: CalendarDate): SessionWindow {
  // Sunday evening follows Friday's RTH; Mon-Thu evenings follow that day's RTH.
  const wd = weekdayOf(eveningStart);
  const rthDate = wd === 0 ? addCalendarDays(eveningStart, -2) : eveningStart;
  return makeRthWindow(rthDate);
}

function cloneSession(session: SessionWindow): SessionWindow {
  return { ...session };
}

function cloneContext(context: MarketSessionContext): MarketSessionContext {
  return {
    active: context.active ? cloneSession(context.active) : null,
    previous: context.previous ? cloneSession(context.previous) : null,
    nextBoundaryMs: context.nextBoundaryMs,
  };
}

let contextCacheMinute = Number.NaN;
let contextCache: MarketSessionContext | null = null;

function computeMarketSessionContext(nowMs: number): MarketSessionContext {
  const local = ctParts(nowMs);
  const minutes = local.hour * 60 + local.minute;
  const today: CalendarDate = { year: local.year, month: local.month, day: local.day };
  const wd = weekdayOf(today);
  const isWeekday = wd >= 1 && wd <= 5;

  // RTH: Mon-Fri 08:30-16:00 CT.
  if (isWeekday && minutes >= RTH_START_MINUTES && minutes < RTH_END_MINUTES) {
    const active = makeRthWindow(today);
    return {
      active,
      previous: makeEveningWindow(addCalendarDays(today, -1)),
      nextBoundaryMs: active.sessionEndMs,
    };
  }

  // Evening: Sun-Thu 17:00 CT -> next weekday 08:30 CT.
  if (isWeekday && minutes < RTH_START_MINUTES) {
    // Early Mon-Fri belongs to the evening session that started the prior day.
    const startDay = addCalendarDays(today, -1);
    const active = makeEveningWindow(startDay);
    return {
      active,
      previous: previousRthForEveningStart(startDay),
      nextBoundaryMs: active.sessionEndMs,
    };
  }
  if ((wd === 0 || (wd >= 1 && wd <= 4)) && minutes >= EVENING_START_MINUTES) {
    const active = makeEveningWindow(today);
    return {
      active,
      previous: previousRthForEveningStart(today),
      nextBoundaryMs: active.sessionEndMs,
    };
  }

  // Between sessions / weekend closed.
  if (isWeekday) {
    // Mon-Thu 16:00-17:00 or Friday after 16:00.
    const previous = makeRthWindow(today);
    if (wd <= 4) {
      return {
        active: null,
        previous,
        nextBoundaryMs: makeEveningWindow(today).sessionStartMs,
      };
    }
    const sunday = addCalendarDays(today, 2);
    return {
      active: null,
      previous,
      nextBoundaryMs: makeEveningWindow(sunday).sessionStartMs,
    };
  }
  if (wd === 6) {
    // Saturday -> Friday RTH completed, next session Sunday 17:00.
    const sunday = addCalendarDays(today, 1);
    return {
      active: null,
      previous: makeRthWindow(addCalendarDays(today, -1)),
      nextBoundaryMs: makeEveningWindow(sunday).sessionStartMs,
    };
  }
  // Sunday before 17:00 -> Friday RTH completed, next session today 17:00.
  return {
    active: null,
    previous: makeRthWindow(addCalendarDays(today, -2)),
    nextBoundaryMs: makeEveningWindow(today).sessionStartMs,
  };
}

/**
 * Resolve the current RTH/evening session context in CT.
 * RTH runs weekdays 08:30-16:00; evening runs Sun-Thu 17:00 -> next weekday 08:30.
 * 16:00-17:00 and Friday afternoon -> Sunday 17:00 are between-session breaks.
 */
export function getMarketSessionContext(nowMs: number): MarketSessionContext {
  const minuteKey = Math.floor(nowMs / 60_000);
  if (contextCache && contextCacheMinute === minuteKey) {
    return cloneContext(contextCache);
  }
  const computed = computeMarketSessionContext(nowMs);
  contextCacheMinute = minuteKey;
  contextCache = computed;
  return cloneContext(computed);
}

/** Chronological session windows (RTH and evening) intersecting [fromMs, toMs]. */
export function listProfileSessionsBetween(fromMs: number, toMs: number): SessionWindow[] {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return [];
  const startLocal = ctParts(fromMs);
  const endLocal = ctParts(toMs);
  const startDate = addCalendarDays({ year: startLocal.year, month: startLocal.month, day: startLocal.day }, -2);
  const endDate = addCalendarDays({ year: endLocal.year, month: endLocal.month, day: endLocal.day }, 2);
  const startUtc = Date.UTC(startDate.year, startDate.month - 1, startDate.day);
  const endUtc = Date.UTC(endDate.year, endDate.month - 1, endDate.day);
  const sessions: SessionWindow[] = [];
  const seen = new Set<string>();
  for (let dayMs = startUtc; dayMs <= endUtc; dayMs += 86_400_000) {
    const date = new Date(dayMs);
    const dateValue: CalendarDate = {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
    };
    const wd = weekdayOf(dateValue);
    const candidates: SessionWindow[] = [];
    if (wd >= 1 && wd <= 5) candidates.push(makeRthWindow(dateValue));
    if (wd === 0 || (wd >= 1 && wd <= 4)) candidates.push(makeEveningWindow(dateValue));
    for (const session of candidates) {
      if (seen.has(session.sessionKey)) continue;
      if (session.sessionStartMs < toMs && session.sessionEndMs > fromMs) {
        seen.add(session.sessionKey);
        sessions.push(session);
      }
    }
  }
  return sessions.sort((a, b) => a.sessionStartMs - b.sessionStartMs);
}

export interface CalculatedValueArea {
  vpoc: number;
  vah: number;
  val: number;
  vwapPrice: number;
}

interface ProfileStats {
  totalVolume: number;
  vwapPrice: number;
  maxVolume: number;
  minTick: number;
  maxTick: number;
  pocTick: number;
  precision: number;
}

/** Shared POC/VWAP summary used by both value-area calculation and VPOC tracking. */
function summarizeProfile(tickVolumes: Map<number, number>, tickSize: number): ProfileStats | null {
  if (tickVolumes.size === 0) return null;
  const precision = decimalsForTickSize(tickSize);
  let totalVolume = 0;
  let priceVolumeSum = 0;
  let maxVolume = 0;
  let minTick = Number.POSITIVE_INFINITY;
  let maxTick = Number.NEGATIVE_INFINITY;

  for (const [tick, rawVolume] of tickVolumes) {
    if (!Number.isFinite(tick) || !Number.isFinite(rawVolume) || rawVolume <= 0) continue;
    const price = ticksToPrice(tick, tickSize, precision);
    totalVolume += rawVolume;
    priceVolumeSum += price * rawVolume;
    if (rawVolume > maxVolume) maxVolume = rawVolume;
    if (tick < minTick) minTick = tick;
    if (tick > maxTick) maxTick = tick;
  }
  if (totalVolume <= 0 || maxVolume <= 0) return null;

  const vwapPrice = priceVolumeSum / totalVolume;
  let pocTick: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const [tick, volume] of tickVolumes) {
    if (volume !== maxVolume) continue;
    const distance = Math.abs(ticksToPrice(tick, tickSize, precision) - vwapPrice);
    if (pocTick === null || distance < bestDistance || (distance === bestDistance && tick < pocTick)) {
      pocTick = tick;
      bestDistance = distance;
    }
  }
  if (pocTick === null) return null;
  return { totalVolume, vwapPrice, maxVolume, minTick, maxTick, pocTick, precision };
}

/**
 * POC + 70% value area over a tick-keyed volume map.
 * POC ties go to the price closest to session VWAP, then lower price.
 * Value area expands two ticks at a time toward the side with greater
 * combined volume, including zero-volume ticks inside the traded range.
 */
export function calculateValueArea(
  levels: Map<number, number>,
  tickSize: number,
  valueAreaPercent = DEFAULT_VALUE_AREA_PERCENT,
): CalculatedValueArea | null {
  if (levels.size === 0) return null;
  const precision = decimalsForTickSize(tickSize);
  const tickVolumes = new Map<number, number>();

  for (const [tick, rawVolume] of levels) {
    if (!Number.isFinite(tick) || !Number.isFinite(rawVolume) || rawVolume <= 0) continue;
    tickVolumes.set(tick, (tickVolumes.get(tick) ?? 0) + rawVolume);
  }
  const stats = summarizeProfile(tickVolumes, tickSize);
  if (!stats) return null;

  const { totalVolume, vwapPrice, maxVolume, minTick, maxTick, pocTick } = stats;
  const volumeAt = (tick: number): number => tickVolumes.get(tick) ?? 0;

  const targetVolume = totalVolume * valueAreaPercent;
  let highTick = pocTick;
  let lowTick = pocTick;
  let includedVolume = volumeAt(pocTick);
  const maxIterations = Math.max(4, (maxTick - minTick + 4) * 2);

  for (let iteration = 0; includedVolume < targetVolume && iteration < maxIterations; iteration += 1) {
    const upAvailable = highTick < maxTick;
    const downAvailable = lowTick > minTick;
    if (!upAvailable && !downAvailable) break;

    const up1 = upAvailable ? volumeAt(highTick + 1) : 0;
    const up2 = upAvailable && highTick + 2 <= maxTick ? volumeAt(highTick + 2) : 0;
    const down1 = downAvailable ? volumeAt(lowTick - 1) : 0;
    const down2 = downAvailable && lowTick - 2 >= minTick ? volumeAt(lowTick - 2) : 0;
    const upSum = upAvailable ? up1 + up2 : -1;
    const downSum = downAvailable ? down1 + down2 : -1;

    if (upSum <= 0 && downSum <= 0) {
      // Both sides' next two ticks are empty: step over the zero-volume gap without changing included volume.
      if (upAvailable) highTick = Math.min(maxTick, highTick + 2);
      if (downAvailable) lowTick = Math.max(minTick, lowTick - 2);
      continue;
    }

    let chooseUp: boolean;
    if (!downAvailable) chooseUp = true;
    else if (!upAvailable) chooseUp = false;
    else if (upSum !== downSum) chooseUp = upSum > downSum;
    else if (up1 !== down1) chooseUp = up1 > down1;
    else chooseUp = true;

    if (chooseUp) {
      const nextHigh = Math.min(maxTick, highTick + 2);
      for (let tick = highTick + 1; tick <= nextHigh; tick += 1) includedVolume += volumeAt(tick);
      highTick = nextHigh;
    } else {
      const nextLow = Math.max(minTick, lowTick - 2);
      for (let tick = nextLow; tick < lowTick; tick += 1) includedVolume += volumeAt(tick);
      lowTick = nextLow;
    }
  }

  return {
    vpoc: ticksToPrice(pocTick, tickSize, precision),
    vah: ticksToPrice(highTick, tickSize, precision),
    val: ticksToPrice(lowTick, tickSize, precision),
    vwapPrice,
  };
}

function normalizeLevelsMap(
  levels: ValueAreaLevel[],
  tickSize: number,
): { map: Map<number, number>; totalVolume: number } {
  const map = new Map<number, number>();
  let totalVolume = 0;
  for (const level of levels) {
    if (!Number.isFinite(level.price) || level.price <= 0) continue;
    if (!Number.isFinite(level.volume) || level.volume <= 0) continue;
    const key = priceToTicks(level.price, tickSize);
    map.set(key, (map.get(key) ?? 0) + level.volume);
    totalVolume += level.volume;
  }
  return { map, totalVolume };
}

function mapToValueAreaLevels(
  map: Map<number, number>,
  tickSize: number,
  precision: number,
): ValueAreaLevel[] {
  return [...map.keys()]
    .sort((a, b) => a - b)
    .map((tick) => ({
      price: ticksToPrice(tick, tickSize, precision),
      volume: map.get(tick) as number,
    }));
}

function cloneMinute(minute: FootprintMinute): FootprintMinute {
  return {
    ...minute,
    levels: minute.levels
      .map((cell) => ({ ...cell }))
      .sort((a, b) => a.price - b.price),
  };
}

function cellTotal(cell: FootprintPriceCell): number {
  return cell.bidVolume + cell.askVolume + cell.neutralVolume;
}

interface MinuteMapMeta {
  source: ValueAreaSource;
  complete: boolean;
}

/** Convert seed buckets into canonical minute footprint records. */
function buildMinuteMap(
  buckets: ValueAreaBucket[] | undefined,
  tickSize: number,
  precision: number,
  meta: MinuteMapMeta,
): Map<number, FootprintMinute> {
  const result = new Map<number, FootprintMinute>();
  if (!Array.isArray(buckets)) return result;
  for (const bucket of buckets) {
    if (!bucket || !Number.isFinite(bucket.timeSec)) continue;
    const time = Math.floor(bucket.timeSec);
    if (time <= 0) continue;
    const cellsByTick = new Map<number, FootprintPriceCell>();
    const addCell = (cell: FootprintPriceCell): void => {
      if (!Number.isFinite(cell.price) || cell.price <= 0) return;
      const bid = Math.max(0, Number.isFinite(cell.bidVolume) ? cell.bidVolume : 0);
      const ask = Math.max(0, Number.isFinite(cell.askVolume) ? cell.askVolume : 0);
      const neutral = Math.max(0, Number.isFinite(cell.neutralVolume) ? cell.neutralVolume : 0);
      if (bid + ask + neutral <= 0) return;
      const tick = priceToTicks(cell.price, tickSize);
      const existing = cellsByTick.get(tick);
      if (existing) {
        existing.bidVolume += bid;
        existing.askVolume += ask;
        existing.neutralVolume += neutral;
        existing.bidTrades = (existing.bidTrades ?? 0) + (cell.bidTrades ?? 0);
        existing.askTrades = (existing.askTrades ?? 0) + (cell.askTrades ?? 0);
        existing.neutralTrades = (existing.neutralTrades ?? 0) + (cell.neutralTrades ?? 0);
        existing.trades = (existing.trades ?? 0) + (cell.trades ?? 0);
      } else {
        cellsByTick.set(tick, {
          price: ticksToPrice(tick, tickSize, precision),
          bidVolume: bid,
          askVolume: ask,
          neutralVolume: neutral,
          bidTrades: cell.bidTrades ?? 0,
          askTrades: cell.askTrades ?? 0,
          neutralTrades: cell.neutralTrades ?? 0,
          trades: cell.trades ?? 0,
        });
      }
    };
    if (Array.isArray(bucket.cells) && bucket.cells.length > 0) {
      for (const cell of bucket.cells) addCell(cell);
    } else if (Array.isArray(bucket.levels)) {
      for (const level of bucket.levels) {
        if (!level || !Number.isFinite(level.price) || level.price <= 0) continue;
        if (!Number.isFinite(level.volume) || level.volume <= 0) continue;
        addCell({
          price: level.price,
          bidVolume: 0,
          askVolume: 0,
          neutralVolume: level.volume,
          bidTrades: 0,
          askTrades: 0,
          neutralTrades: 0,
          trades: 0,
        });
      }
    }
    if (cellsByTick.size === 0) continue;
    const sortedTicks = [...cellsByTick.keys()].sort((a, b) => a - b);
    const levels = sortedTicks.map((tick) => cellsByTick.get(tick) as FootprintPriceCell);
    const minPrice = blocksToPrice(sortedTicks[0], tickSize, precision);
    const maxPrice = blocksToPrice(sortedTicks[sortedTicks.length - 1], tickSize, precision);
    const totalFromCells = levels.reduce((sum, cell) => sum + cellTotal(cell), 0);
    const resolvedOpen = Number.isFinite(bucket.open) && (bucket.open as number) > 0 ? (bucket.open as number) : minPrice;
    const resolvedHigh = Number.isFinite(bucket.high) && (bucket.high as number) > 0 ? (bucket.high as number) : maxPrice;
    const resolvedLow = Number.isFinite(bucket.low) && (bucket.low as number) > 0 ? (bucket.low as number) : minPrice;
    const resolvedClose =
      Number.isFinite(bucket.close) && (bucket.close as number) > 0 ? (bucket.close as number) : maxPrice;
    const existingMinute = result.get(time);
    if (existingMinute) {
      // Merge duplicate buckets for the same minute.
      const merged = buildMinuteMap(
        [
          {
            timeSec: time,
            levels: [],
            cells: [...existingMinute.levels, ...levels],
            open: existingMinute.open,
            high: Math.max(existingMinute.high, resolvedHigh),
            low: Math.min(existingMinute.low, resolvedLow),
            close: resolvedClose,
            volume: existingMinute.volume + (Number.isFinite(bucket.volume) && (bucket.volume as number) > 0 ? (bucket.volume as number) : totalFromCells),
            trades: existingMinute.trades + (Number.isFinite(bucket.trades) && (bucket.trades as number) > 0 ? (bucket.trades as number) : 0),
          },
        ],
        tickSize,
        precision,
        meta,
      );
      const mergedMinute = merged.get(time);
      if (mergedMinute) result.set(time, mergedMinute);
      continue;
    }
    const volume =
      Number.isFinite(bucket.volume) && (bucket.volume as number) >= 0 ? (bucket.volume as number) : totalFromCells;
    result.set(time, {
      time,
      open: resolvedOpen,
      high: Math.max(resolvedHigh, resolvedLow, resolvedOpen, resolvedClose),
      low: Math.min(resolvedLow, resolvedHigh, resolvedOpen, resolvedClose),
      close: resolvedClose,
      volume,
      trades: Number.isFinite(bucket.trades) && (bucket.trades as number) >= 0 ? (bucket.trades as number) : 0,
      levels,
      complete: meta.complete,
      source: meta.source,
    });
  }
  return result;
}

function blocksToPrice(tick: number, tickSize: number, precision: number): number {
  return ticksToPrice(tick, tickSize, precision);
}

function buildVpocHistoryForSession(
  finalLevels: Map<number, number>,
  buckets: ValueAreaBucket[] | undefined,
  session: SessionWindow,
  tickSize: number,
  precision: number,
  fallbackTimeMs: number,
): ValueAreaVpocStep[] {
  const history: ValueAreaVpocStep[] = [];
  const record = (timeMs: number, price: number): void => {
    if (!Number.isFinite(timeMs)) return;
    const last = history[history.length - 1];
    if (last && last.price === price) return;
    const orderedTimeMs = last ? Math.max(timeMs, last.timeMs) : timeMs;
    history.push({ timeMs: orderedTimeMs, price });
  };
  const vpocPriceFor = (levels: Map<number, number>): number | null => {
    const stats = summarizeProfile(levels, tickSize);
    if (!stats) return null;
    return ticksToPrice(stats.pocTick, tickSize, precision);
  };

  if (buckets && buckets.length > 0) {
    const inSession = buckets
      .map((bucket) => ({
        timeMs: Number.isFinite(bucket.timeSec) ? Math.floor(bucket.timeSec) * 1000 : Number.NaN,
        levels: Array.isArray(bucket.levels) ? bucket.levels : [],
      }))
      .filter(
        (bucket) =>
          Number.isFinite(bucket.timeMs) &&
          bucket.timeMs >= session.sessionStartMs &&
          bucket.timeMs < session.sessionEndMs,
      )
      .sort((a, b) => a.timeMs - b.timeMs);
    const cumulative = new Map<number, number>();
    for (const bucket of inSession) {
      for (const level of bucket.levels) {
        if (!Number.isFinite(level.price) || level.price <= 0) continue;
        if (!Number.isFinite(level.volume) || level.volume <= 0) continue;
        const key = priceToTicks(level.price, tickSize);
        cumulative.set(key, (cumulative.get(key) ?? 0) + level.volume);
      }
      const vpocPrice = vpocPriceFor(cumulative);
      if (vpocPrice !== null) record(bucket.timeMs, vpocPrice);
    }
  }

  const finalVpoc = vpocPriceFor(finalLevels);
  if (finalVpoc !== null) {
    const last = history[history.length - 1];
    if (!last || last.price !== finalVpoc) record(fallbackTimeMs, finalVpoc);
  }
  return history;
}

export interface VolumeProfileSeedInput {
  levels: ValueAreaLevel[];
  /** Chronological buckets used to reconstruct the developing VPOC step path. */
  buckets?: ValueAreaBucket[];
  nowMs: number;
  complete: boolean;
  source: ValueAreaSource;
  coverageStartMs?: number;
  session?: SessionWindow;
}

export interface CompletedProfileSeedInput {
  session: SessionWindow;
  levels: ValueAreaLevel[];
  buckets?: ValueAreaBucket[];
  complete: boolean;
  source: ValueAreaSource;
  nowMs: number;
  /** Mark as the immediately previous completed session reference. */
  previous?: boolean;
}

export interface PreviousProfileSeedInput {
  levels: ValueAreaLevel[];
  buckets?: ValueAreaBucket[];
  session: SessionWindow;
  complete: boolean;
  source: ValueAreaSource;
  nowMs: number;
}

export interface ValueProfileEngineOptions {
  tickSize: number;
  valueAreaPercent?: number;
  now?: () => number;
}

export class VolumeProfileEngine {
  private readonly tickSize: number;
  private readonly precision: number;
  private readonly valueAreaPercent: number;
  private readonly now: () => number;
  private readonly levels = new Map<number, number>();
  private activeSession: SessionWindow | null = null;
  private activeKey: string | null = null;
  private clockInitialized = false;
  private previousSessionKey: string | null = null;
  private previousValueArea: PreviousValueAreaSnapshot | null = null;
  private readonly completedSessions = new Map<string, ValueAreaSessionProfile>();
  private readonly completedMinutes = new Map<string, { session: SessionWindow; minutes: Map<number, FootprintMinute> }>();
  private activeMinutes = new Map<number, FootprintMinute>();
  private totalVolume = 0;
  private complete = false;
  private coverageStartMs?: number;
  private source: ValueAreaSource = 'live';
  private updatedAt = 0;
  private vpocHistory: ValueAreaVpocStep[] = [];
  private version = 0;
  private cachedVersion = -1;
  private cachedSnapshot: ValueAreaSnapshot | null = null;

  constructor(options: ValueProfileEngineOptions) {
    if (!Number.isFinite(options.tickSize) || options.tickSize <= 0) {
      throw new Error(`VolumeProfileEngine requires a positive tick size (received ${options.tickSize})`);
    }
    const percent = options.valueAreaPercent ?? DEFAULT_VALUE_AREA_PERCENT;
    if (!Number.isFinite(percent) || percent <= 0 || percent > 1) {
      throw new Error(`Invalid value area percent: ${percent}`);
    }
    this.tickSize = options.tickSize;
    this.precision = decimalsForTickSize(options.tickSize);
    this.valueAreaPercent = percent;
    this.now = options.now ?? (() => Date.now());
    this.advanceClock(this.now());
  }

  /**
   * Re-evaluate the CT session clock. At a session end the finished profile is
   * archived as previousValueArea and the active profile is cleared; at the
   * next session start the active profile starts fresh.
   */
  advanceClock(nowMs: number = this.now()): boolean {
    const context = getMarketSessionContext(nowMs);
    const nextActive = context.active;
    const nextKey = nextActive ? nextActive.sessionKey : null;

    if (!this.clockInitialized) {
      this.clockInitialized = true;
      this.activeSession = nextActive ? cloneSession(nextActive) : null;
      this.activeKey = nextKey;
      this.updatedAt = nowMs;
      this.invalidate();
      return false;
    }

    if (nextKey === this.activeKey) {
      this.activeSession = nextActive ? cloneSession(nextActive) : null;
      return false;
    }

    if (this.activeSession) this.archiveCurrentAsPrevious(nowMs);
    this.activeSession = nextActive ? cloneSession(nextActive) : null;
    this.activeKey = nextKey;
    this.clearCurrent(nowMs);
    this.invalidate();
    return true;
  }

  getSession(): SessionWindow | null {
    return this.activeSession ? cloneSession(this.activeSession) : null;
  }

  getNextBoundaryMs(nowMs: number = this.now()): number {
    return getMarketSessionContext(nowMs).nextBoundaryMs;
  }

  getPreviousValueArea(): PreviousValueAreaSnapshot | undefined {
    return this.previousValueArea ? { ...this.previousValueArea } : undefined;
  }

  /** All loaded/completed session profiles plus the active profile (if it has volume). */
  getSessionProfiles(): ValueAreaSessionProfile[] {
    const profiles: ValueAreaSessionProfile[] = [];
    for (const profile of this.completedSessions.values()) {
      profiles.push({
        ...profile,
        previous: profile.sessionKey === this.previousSessionKey,
        vpocHistory: profile.vpocHistory.map((step) => ({ ...step })),
        levels: profile.levels.map((level) => ({ ...level })),
      });
    }
    if (this.activeSession && this.levels.size > 0 && this.totalVolume > 0) {
      const calculated = calculateValueArea(this.levels, this.tickSize, this.valueAreaPercent);
      if (calculated) {
        profiles.push({
          sessionKey: this.activeSession.sessionKey,
          sessionKind: this.activeSession.kind,
          sessionDate: this.activeSession.sessionDate,
          sessionStartMs: this.activeSession.sessionStartMs,
          sessionEndMs: this.activeSession.sessionEndMs,
          active: true,
          previous: false,
          vpoc: calculated.vpoc,
          vah: calculated.vah,
          val: calculated.val,
          totalVolume: this.totalVolume,
          complete: this.complete,
          source: this.source,
          updatedAt: this.updatedAt,
          vpocHistory: this.vpocHistory.map((step) => ({ ...step })),
          levels: this.getLevels(),
        });
      }
    }
    return profiles.sort((a, b) => a.sessionStartMs - b.sessionStartMs);
  }

  /**
   * Add a real live trade. It only counts while the wall-clock session is
   * actively accumulating and the trade timestamp lies in that same session.
   * Snapshot seeds must never be passed here.
   */
  addTrade(
    price: number,
    size: number,
    eventTimeMs: number,
    nowMs: number = this.now(),
    aggressor: Aggressor = 'unknown',
  ): { added: boolean; sessionChanged: boolean; minute?: FootprintMinute } {
    if (!Number.isFinite(price) || price <= 0) return { added: false, sessionChanged: false };
    if (!Number.isFinite(size) || size <= 0) return { added: false, sessionChanged: false };
    if (!Number.isFinite(eventTimeMs) || eventTimeMs <= 0) return { added: false, sessionChanged: false };

    const sessionChanged = this.advanceClock(nowMs);
    const session = this.activeSession;
    if (!session) return { added: false, sessionChanged };
    if (eventTimeMs < session.sessionStartMs || eventTimeMs >= session.sessionEndMs) {
      return { added: false, sessionChanged };
    }

    const key = priceToTicks(price, this.tickSize);
    this.levels.set(key, (this.levels.get(key) ?? 0) + size);
    this.totalVolume += size;
    const minute = this.applyTradeToActiveMinute(key, price, size, eventTimeMs, aggressor);
    const vpocPrice = this.vpocPriceFor(this.levels);
    if (vpocPrice !== null) this.recordVpocStep(eventTimeMs, vpocPrice);
    this.updatedAt = nowMs;
    this.invalidate();
    return { added: true, sessionChanged, ...(minute ? { minute } : {}) };
  }

  private applyTradeToActiveMinute(
    tick: number,
    price: number,
    size: number,
    eventTimeMs: number,
    aggressor: Aggressor,
  ): FootprintMinute {
    const timeSec = Math.floor(eventTimeMs / 60_000) * 60;
    const roundedPrice = ticksToPrice(tick, this.tickSize, this.precision);
    let minute = this.activeMinutes.get(timeSec);
    if (!minute) {
      minute = {
        time: timeSec,
        open: roundedPrice,
        high: roundedPrice,
        low: roundedPrice,
        close: roundedPrice,
        volume: 0,
        trades: 0,
        levels: [],
        complete: false,
        source: 'live',
      };
      this.activeMinutes.set(timeSec, minute);
    }
    minute.high = Math.max(minute.high, roundedPrice);
    minute.low = Math.min(minute.low, roundedPrice);
    minute.close = roundedPrice;
    minute.volume += size;
    minute.trades += 1;
    let cell = minute.levels.find((level) => priceToTicks(level.price, this.tickSize) === tick);
    if (!cell) {
      cell = {
        price: roundedPrice,
        bidVolume: 0,
        askVolume: 0,
        neutralVolume: 0,
        bidTrades: 0,
        askTrades: 0,
        neutralTrades: 0,
        trades: 0,
      };
      minute.levels.push(cell);
    }
    if (aggressor === 'buy') {
      cell.askVolume += size;
      cell.askTrades = (cell.askTrades ?? 0) + 1;
    } else if (aggressor === 'sell') {
      cell.bidVolume += size;
      cell.bidTrades = (cell.bidTrades ?? 0) + 1;
    } else {
      cell.neutralVolume += size;
      cell.neutralTrades = (cell.neutralTrades ?? 0) + 1;
    }
    cell.trades = (cell.trades ?? 0) + 1;
    const out = cloneMinute(minute);
    if (this.activeSession) {
      out.sessionKey = this.activeSession.sessionKey;
      out.sessionKind = this.activeSession.kind;
      out.sessionDate = this.activeSession.sessionDate;
      out.sessionStartMs = this.activeSession.sessionStartMs;
      out.sessionEndMs = this.activeSession.sessionEndMs;
    }
    return out;
  }

  /** Canonical minute footprint data for TPO charts (native profiles + live trades). */
  getFootprintMinutes(fromSec = 0, toSec = Number.POSITIVE_INFINITY): FootprintMinute[] {
    const byTime = new Map<number, FootprintMinute>();
    const tagSession = (minute: FootprintMinute, session: SessionWindow): FootprintMinute => ({
      ...cloneMinute(minute),
      sessionKey: session.sessionKey,
      sessionKind: session.kind,
      sessionDate: session.sessionDate,
      sessionStartMs: session.sessionStartMs,
      sessionEndMs: session.sessionEndMs,
    });
    for (const entry of this.completedMinutes.values()) {
      for (const [time, minute] of entry.minutes) {
        if (time < fromSec || time > toSec) continue;
        byTime.set(time, tagSession(minute, entry.session));
      }
    }
    if (this.activeSession) {
      for (const [time, minute] of this.activeMinutes) {
        if (time < fromSec || time > toSec) continue;
        byTime.set(time, tagSession(minute, this.activeSession));
      }
    }
    return [...byTime.keys()].sort((a, b) => a - b).map((time) => byTime.get(time) as FootprintMinute);
  }

  /** Replace the active profile with a session seed (startup/reconnect view). */
  seed(input: VolumeProfileSeedInput): void {
    const context = getMarketSessionContext(input.nowMs);
    const session = input.session ?? context.active;
    if (!session) {
      this.clockInitialized = true;
      this.activeKey = null;
      this.activeSession = null;
      this.clearCurrent(input.nowMs);
      this.invalidate();
      return;
    }

    this.clockInitialized = true;
    this.activeSession = cloneSession(session);
    this.activeKey = session.sessionKey;
    this.completedSessions.delete(session.sessionKey);
    this.completedMinutes.delete(session.sessionKey);
    this.activeMinutes = buildMinuteMap(input.buckets, this.tickSize, this.precision, {
      source: input.source,
      complete: input.complete,
    });
    const normalized = normalizeLevelsMap(input.levels, this.tickSize);
    this.levels.clear();
    for (const [tick, volume] of normalized.map) this.levels.set(tick, volume);
    this.totalVolume = normalized.totalVolume;
    this.complete = input.complete;
    this.coverageStartMs = input.coverageStartMs;
    this.source = input.source;
    this.updatedAt = input.nowMs;
    const fallbackTimeMs =
      input.nowMs >= session.sessionEndMs
        ? Math.max(session.sessionStartMs, session.sessionEndMs - 1000)
        : Math.min(Math.max(input.nowMs, session.sessionStartMs), session.sessionEndMs - 1);
    this.vpocHistory = buildVpocHistoryForSession(
      this.levels,
      input.buckets,
      session,
      this.tickSize,
      this.precision,
      fallbackTimeMs,
    );
    this.invalidate();
  }

  /** Add/replace a completed session profile (used for previous and historical sessions). */
  seedCompletedSession(input: CompletedProfileSeedInput): void {
    const normalized = normalizeLevelsMap(input.levels, this.tickSize);
    const calculated = calculateValueArea(normalized.map, this.tickSize, this.valueAreaPercent);
    if (!calculated || normalized.totalVolume <= 0) {
      this.completedSessions.delete(input.session.sessionKey);
      this.completedMinutes.delete(input.session.sessionKey);
      if (input.previous) {
        this.previousValueArea = null;
        this.previousSessionKey = null;
      }
      return;
    }
    const minuteMap = buildMinuteMap(input.buckets, this.tickSize, this.precision, {
      source: input.source,
      complete: input.complete,
    });
    if (minuteMap.size > 0) {
      this.completedMinutes.set(input.session.sessionKey, {
        session: cloneSession(input.session),
        minutes: minuteMap,
      });
    } else {
      this.completedMinutes.delete(input.session.sessionKey);
    }
    const fallbackTimeMs = Math.max(
      input.session.sessionStartMs,
      input.session.sessionEndMs - 1000,
    );
    const vpocHistory = buildVpocHistoryForSession(
      normalized.map,
      input.buckets,
      input.session,
      this.tickSize,
      this.precision,
      fallbackTimeMs,
    );
    const profile: ValueAreaSessionProfile = {
      sessionKey: input.session.sessionKey,
      sessionKind: input.session.kind,
      sessionDate: input.session.sessionDate,
      sessionStartMs: input.session.sessionStartMs,
      sessionEndMs: input.session.sessionEndMs,
      active: false,
      previous: false,
      vpoc: calculated.vpoc,
      vah: calculated.vah,
      val: calculated.val,
      totalVolume: normalized.totalVolume,
      complete: input.complete,
      source: input.source,
      updatedAt: input.nowMs,
      vpocHistory,
      levels: mapToValueAreaLevels(normalized.map, this.tickSize, this.precision),
    };
    this.completedSessions.set(input.session.sessionKey, profile);
    if (input.previous) {
      this.previousSessionKey = input.session.sessionKey;
      this.previousValueArea = {
        vpoc: profile.vpoc,
        vah: profile.vah,
        val: profile.val,
        totalVolume: profile.totalVolume,
        sessionKind: profile.sessionKind,
        sessionDate: profile.sessionDate,
        sessionStartMs: profile.sessionStartMs,
        sessionEndMs: profile.sessionEndMs,
        complete: profile.complete,
        source: profile.source,
        updatedAt: input.nowMs,
      };
    }
  }

  /** Seed the final VAH/VAL/VPOC summary of the previous completed session. */
  seedPrevious(input: PreviousProfileSeedInput): void {
    this.seedCompletedSession({ ...input, previous: true });
  }

  getLevelCount(): number {
    return this.levels.size;
  }

  getTotalVolume(): number {
    return this.totalVolume;
  }

  getLevels(): ValueAreaLevel[] {
    return [...this.levels.keys()]
      .sort((a, b) => a - b)
      .map((tick) => ({
        price: ticksToPrice(tick, this.tickSize, this.precision),
        volume: this.levels.get(tick) as number,
      }));
  }

  getSnapshot(): ValueAreaSnapshot {
    if (this.cachedSnapshot && this.cachedVersion === this.version) {
      return this.cloneSnapshot(this.cachedSnapshot);
    }
    const session = this.activeSession;
    const base = {
      totalVolume: this.totalVolume,
      complete: this.complete,
      source: this.source,
      updatedAt: this.updatedAt,
      vpocHistory: this.vpocHistory.map((step) => ({ ...step })),
      ...(session
        ? {
            sessionKind: session.kind,
            sessionDate: session.sessionDate,
            sessionStartMs: session.sessionStartMs,
            sessionEndMs: session.sessionEndMs,
          }
        : {}),
      ...(this.coverageStartMs !== undefined ? { coverageStartMs: this.coverageStartMs } : {}),
    };

    let snapshot: ValueAreaSnapshot;
    if (!session) {
      snapshot = { ...base, vpoc: null, vah: null, val: null, phase: 'between' };
    } else if (this.levels.size === 0 || this.totalVolume <= 0) {
      snapshot = { ...base, vpoc: null, vah: null, val: null, phase: 'empty' };
    } else {
      const calculated = calculateValueArea(this.levels, this.tickSize, this.valueAreaPercent);
      snapshot = calculated
        ? {
            ...base,
            vpoc: calculated.vpoc,
            vah: calculated.vah,
            val: calculated.val,
            phase: 'accumulating',
          }
        : { ...base, vpoc: null, vah: null, val: null, phase: 'empty' };
    }
    this.cachedVersion = this.version;
    this.cachedSnapshot = snapshot;
    return this.cloneSnapshot(snapshot);
  }

  private cloneSnapshot(snapshot: ValueAreaSnapshot): ValueAreaSnapshot {
    return { ...snapshot, vpocHistory: snapshot.vpocHistory.map((step) => ({ ...step })) };
  }

  private vpocPriceFor(levels: Map<number, number>): number | null {
    const stats = summarizeProfile(levels, this.tickSize);
    if (!stats) return null;
    return ticksToPrice(stats.pocTick, this.tickSize, this.precision);
  }

  private recordVpocStep(timeMs: number, price: number): void {
    const last = this.vpocHistory[this.vpocHistory.length - 1];
    if (last && last.price === price) return;
    if (!Number.isFinite(timeMs)) return;
    const orderedTimeMs = last ? Math.max(timeMs, last.timeMs) : timeMs;
    this.vpocHistory.push({ timeMs: orderedTimeMs, price });
  }

  private archiveCurrentAsPrevious(nowMs: number): void {
    const session = this.activeSession;
    if (!session) return;
    if (this.levels.size === 0 || this.totalVolume <= 0) {
      this.completedSessions.delete(session.sessionKey);
      this.completedMinutes.delete(session.sessionKey);
      this.previousValueArea = null;
      this.previousSessionKey = null;
      return;
    }
    const calculated = calculateValueArea(this.levels, this.tickSize, this.valueAreaPercent);
    if (!calculated) {
      this.completedSessions.delete(session.sessionKey);
      this.completedMinutes.delete(session.sessionKey);
      this.previousValueArea = null;
      this.previousSessionKey = null;
      return;
    }
    if (this.activeMinutes.size > 0) {
      this.completedMinutes.set(session.sessionKey, {
        session: cloneSession(session),
        minutes: this.activeMinutes,
      });
    } else {
      this.completedMinutes.delete(session.sessionKey);
    }
    const profile: ValueAreaSessionProfile = {
      sessionKey: session.sessionKey,
      sessionKind: session.kind,
      sessionDate: session.sessionDate,
      sessionStartMs: session.sessionStartMs,
      sessionEndMs: session.sessionEndMs,
      active: false,
      previous: false,
      vpoc: calculated.vpoc,
      vah: calculated.vah,
      val: calculated.val,
      totalVolume: this.totalVolume,
      complete: this.complete,
      source: this.source,
      updatedAt: nowMs,
      vpocHistory: this.vpocHistory.map((step) => ({ ...step })),
      levels: this.getLevels(),
    };
    this.completedSessions.set(session.sessionKey, profile);
    this.previousSessionKey = session.sessionKey;
    this.previousValueArea = {
      vpoc: profile.vpoc,
      vah: profile.vah,
      val: profile.val,
      totalVolume: profile.totalVolume,
      sessionKind: profile.sessionKind,
      sessionDate: profile.sessionDate,
      sessionStartMs: profile.sessionStartMs,
      sessionEndMs: profile.sessionEndMs,
      complete: profile.complete,
      source: profile.source,
      updatedAt: nowMs,
    };
  }

  private clearCurrent(nowMs: number): void {
    this.levels.clear();
    this.totalVolume = 0;
    this.complete = false;
    this.coverageStartMs = undefined;
    this.source = 'live';
    this.updatedAt = nowMs;
    this.vpocHistory = [];
    this.activeMinutes = new Map();
  }

  private invalidate(): void {
    this.version += 1;
  }
}
