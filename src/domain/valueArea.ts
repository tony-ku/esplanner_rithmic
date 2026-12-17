import { decimalsForTickSize, priceToTicks, ticksToPrice } from './price.js';
import type {
  ValueAreaBucket,
  ValueAreaLevel,
  ValueAreaSnapshot,
  ValueAreaSource,
  ValueAreaVpocStep,
} from './types.js';

export const VALUE_AREA_TIME_ZONE = 'America/Chicago';
export const RTH_START_HOUR = 8;
export const RTH_START_MINUTE = 30;
export const RTH_END_HOUR = 16;
export const RTH_END_MINUTE = 0;
export const DEFAULT_VALUE_AREA_PERCENT = 0.7;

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

function addCalendarDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function isWeekday(year: number, month: number, day: number): boolean {
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return weekday >= 1 && weekday <= 5;
}

/** Convert a CT wall-clock date/time to UTC epoch milliseconds (DST-safe, no transition at 08:30/16:00). */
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

export interface RthSessionInfo {
  sessionDate: string;
  sessionStartMs: number;
  sessionEndMs: number;
  phase: 'accumulating' | 'frozen';
  /** Next weekday 08:30 CT reset strictly after the reference time. */
  nextResetMs: number;
}

/**
 * Resolve the RTH (08:30-16:00 CT, weekdays) session relevant to `nowMs`.
 * Before 08:30 or after 16:00/weekend it returns the latest completed weekday
 * RTH session in `frozen` phase. Monday 08:30 replaces Friday's frozen session.
 */
export function getRthSession(nowMs: number): RthSessionInfo {
  const local = ctParts(nowMs);

  let chosen: { year: number; month: number; day: number; startMs: number; endMs: number } | undefined;
  for (let offset = 0; offset <= 7; offset += 1) {
    const date = addCalendarDays(local.year, local.month, local.day, -offset);
    if (!isWeekday(date.year, date.month, date.day)) continue;
    const startMs = ctWallTimeToEpochMs(date.year, date.month, date.day, RTH_START_HOUR, RTH_START_MINUTE);
    if (startMs <= nowMs) {
      const endMs = ctWallTimeToEpochMs(date.year, date.month, date.day, RTH_END_HOUR, RTH_END_MINUTE);
      chosen = { ...date, startMs, endMs };
      break;
    }
  }
  if (!chosen) {
    // Should be unreachable, but keep the function total.
    const startMs = ctWallTimeToEpochMs(local.year, local.month, local.day, RTH_START_HOUR, RTH_START_MINUTE);
    const endMs = ctWallTimeToEpochMs(local.year, local.month, local.day, RTH_END_HOUR, RTH_END_MINUTE);
    chosen = { year: local.year, month: local.month, day: local.day, startMs, endMs };
  }

  let nextResetMs: number | undefined;
  for (let offset = 0; offset <= 8; offset += 1) {
    const date = addCalendarDays(local.year, local.month, local.day, offset);
    if (!isWeekday(date.year, date.month, date.day)) continue;
    const candidate = ctWallTimeToEpochMs(date.year, date.month, date.day, RTH_START_HOUR, RTH_START_MINUTE);
    if (candidate > nowMs) {
      nextResetMs = candidate;
      break;
    }
  }
  if (nextResetMs === undefined) {
    nextResetMs = chosen.startMs + 8 * 24 * 60 * 60 * 1000;
  }

  return {
    sessionDate: dateKey(chosen.year, chosen.month, chosen.day),
    sessionStartMs: chosen.startMs,
    sessionEndMs: chosen.endMs,
    phase: nowMs < chosen.endMs ? 'accumulating' : 'frozen',
    nextResetMs,
  };
}

/** Next boundary for the profile state machine: 16:00 freeze while accumulating, else next 08:30 reset. */
export function getNextRthBoundary(nowMs: number): number {
  const session = getRthSession(nowMs);
  return session.phase === 'accumulating' ? session.sessionEndMs : session.nextResetMs;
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

export interface VolumeProfileSeedInput {
  levels: ValueAreaLevel[];
  /** Chronological buckets used to reconstruct the developing VPOC step path. */
  buckets?: ValueAreaBucket[];
  nowMs: number;
  complete: boolean;
  source: ValueAreaSource;
  coverageStartMs?: number;
  session?: RthSessionInfo;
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
  private session: RthSessionInfo | null = null;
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

  /** Re-evaluate the CT session clock; resets at a new RTH date, freezes at 16:00. */
  advanceClock(nowMs: number = this.now()): boolean {
    const info = getRthSession(nowMs);
    if (!this.session || this.session.sessionDate !== info.sessionDate) {
      this.resetForSession(info, nowMs);
      return true;
    }
    if (this.session.phase !== info.phase) {
      this.session = { ...info };
      this.updatedAt = nowMs;
      this.invalidate();
      return true;
    }
    this.session = { ...info };
    return false;
  }

  getSession(): RthSessionInfo | null {
    return this.session ? { ...this.session } : null;
  }

  getNextBoundaryMs(nowMs: number = this.now()): number {
    return getNextRthBoundary(nowMs);
  }

  /**
   * Add a real live trade. It only counts while the current wall-clock session
   * is accumulating (08:30-16:00 CT weekday) and the trade timestamp lies in
   * that same RTH window. Snapshot seeds must never be passed here.
   */
  addTrade(
    price: number,
    size: number,
    eventTimeMs: number,
    nowMs: number = this.now(),
  ): { added: boolean; sessionChanged: boolean } {
    if (!Number.isFinite(price) || price <= 0) return { added: false, sessionChanged: false };
    if (!Number.isFinite(size) || size <= 0) return { added: false, sessionChanged: false };
    if (!Number.isFinite(eventTimeMs) || eventTimeMs <= 0) return { added: false, sessionChanged: false };

    const sessionChanged = this.advanceClock(nowMs);
    const session = this.session;
    if (!session || session.phase !== 'accumulating') return { added: false, sessionChanged };
    if (eventTimeMs < session.sessionStartMs || eventTimeMs >= session.sessionEndMs) {
      return { added: false, sessionChanged };
    }

    const key = priceToTicks(price, this.tickSize);
    this.levels.set(key, (this.levels.get(key) ?? 0) + size);
    this.totalVolume += size;
    const vpocPrice = this.vpocPriceFor(this.levels);
    if (vpocPrice !== null) this.recordVpocStep(eventTimeMs, vpocPrice);
    this.updatedAt = nowMs;
    this.invalidate();
    return { added: true, sessionChanged };
  }

  /** Replace the whole profile with a session seed (startup/reconnect/frozen view). */
  seed(input: VolumeProfileSeedInput): void {
    const info = input.session ?? getRthSession(input.nowMs);
    this.session = { ...info };
    this.levels.clear();
    this.totalVolume = 0;
    for (const level of input.levels) {
      if (!Number.isFinite(level.price) || level.price <= 0) continue;
      if (!Number.isFinite(level.volume) || level.volume <= 0) continue;
      const key = priceToTicks(level.price, this.tickSize);
      this.levels.set(key, (this.levels.get(key) ?? 0) + level.volume);
      this.totalVolume += level.volume;
    }
    this.complete = input.complete;
    this.coverageStartMs = input.coverageStartMs;
    this.source = input.source;
    this.updatedAt = input.nowMs;
    this.vpocHistory = [];

    const finalVpoc = this.vpocPriceFor(this.levels);
    if (finalVpoc !== null) {
      this.buildSeedHistory(input.buckets, info);
      const last = this.vpocHistory[this.vpocHistory.length - 1];
      if (!last || last.price !== finalVpoc) {
        const fallbackTimeMs =
          info.phase === 'frozen'
            ? Math.max(info.sessionStartMs, info.sessionEndMs - 1000)
            : Math.min(Math.max(input.nowMs, info.sessionStartMs), info.sessionEndMs - 1);
        this.recordVpocStep(fallbackTimeMs, finalVpoc);
      }
    }
    this.invalidate();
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
    const session = this.session;
    const base = {
      totalVolume: this.totalVolume,
      complete: this.complete,
      source: this.source,
      updatedAt: this.updatedAt,
      vpocHistory: this.vpocHistory.map((step) => ({ ...step })),
      ...(session
        ? {
            sessionDate: session.sessionDate,
            sessionStartMs: session.sessionStartMs,
            sessionEndMs: session.sessionEndMs,
          }
        : {}),
      ...(this.coverageStartMs !== undefined ? { coverageStartMs: this.coverageStartMs } : {}),
    };

    let snapshot: ValueAreaSnapshot;
    if (!session || this.levels.size === 0 || this.totalVolume <= 0) {
      snapshot = { ...base, vpoc: null, vah: null, val: null, phase: 'empty' };
    } else {
      const calculated = calculateValueArea(this.levels, this.tickSize, this.valueAreaPercent);
      snapshot = calculated
        ? {
            ...base,
            vpoc: calculated.vpoc,
            vah: calculated.vah,
            val: calculated.val,
            phase: session.phase === 'accumulating' ? 'accumulating' : 'frozen',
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

  private buildSeedHistory(buckets: ValueAreaBucket[] | undefined, session: RthSessionInfo): void {
    if (!buckets || buckets.length === 0) return;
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
        const key = priceToTicks(level.price, this.tickSize);
        cumulative.set(key, (cumulative.get(key) ?? 0) + level.volume);
      }
      const vpocPrice = this.vpocPriceFor(cumulative);
      if (vpocPrice !== null) this.recordVpocStep(bucket.timeMs, vpocPrice);
    }
  }

  private resetForSession(info: RthSessionInfo, nowMs: number): void {
    this.session = { ...info };
    this.levels.clear();
    this.totalVolume = 0;
    this.complete = false;
    this.coverageStartMs = undefined;
    this.source = 'live';
    this.updatedAt = nowMs;
    this.vpocHistory = [];
    this.invalidate();
  }

  private invalidate(): void {
    this.version += 1;
  }
}
