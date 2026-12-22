// Pure helpers for Heatmap mode: liquidity coloring, net-delta bubbles and
// inferred MBO markers (stop-like sweeps and iceberg-like replenishment).
// No DOM or browser APIs so the functions can be unit tested under Node.

const EPS = 1e-9;

/** Maximum horizontal zoom-out horizon and live-buffer compaction tiers. */
export const HEATMAP_MAX_VIEW_MS = 2 * 60 * 60 * 1000;
export const HEATMAP_FINE_LIVE_MS = 10 * 60 * 1000;
export const HEATMAP_MID_LIVE_MS = 30 * 60 * 1000;
export const HEATMAP_FINE_TARGET_MS = 1000;
export const HEATMAP_MID_TARGET_MS = 5000;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function bucketDuration(bucket) {
  const duration = finiteNumber(bucket?.durationMs);
  return duration && duration > 0 ? duration : 250;
}

function bucketEndMs(bucket) {
  return Number(bucket.timeMs) + bucketDuration(bucket);
}

function normalizePrice(price) {
  return Number(Number(price).toPrecision(12));
}

function validBucket(bucket) {
  return bucket && finiteNumber(bucket.timeMs) !== null && Array.isArray(bucket.levels) && Array.isArray(bucket.trades);
}

function sortedBuckets(buckets) {
  return (Array.isArray(buckets) ? buckets : [])
    .filter(validBucket)
    .map((bucket) => ({
      ...bucket,
      timeMs: Number(bucket.timeMs),
      durationMs: bucketDuration(bucket),
      levels: bucket.levels,
      trades: bucket.trades,
      flow: Array.isArray(bucket.flow) ? bucket.flow : [],
    }))
    .sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * Liquidity color range across detected (positive) cells. The dark end is the
 * actual minimum liquidity detected, not zero; zero/absent cells stay
 * undrawn background. The high end defaults to the 98th percentile so isolated
 * walls stand out without flattening normal depth.
 */
export function computeLiquidityRange(values, highQuantile = 0.98) {
  const positive = (Array.isArray(values) ? values : [])
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  if (positive.length === 0) return { min: 0, max: 1, count: 0 };
  const q = clamp(Number.isFinite(Number(highQuantile)) ? Number(highQuantile) : 0.98, 0, 1);
  const index = Math.min(positive.length - 1, Math.max(0, Math.floor(q * (positive.length - 1))));
  const min = positive[0];
  return { min, max: Math.max(min, positive[index]), count: positive.length };
}

/** High-end liquidity reference (kept for callers that only need the scale max). */
export function computeLiquidityScale(values, quantile = 0.98) {
  const { min, max, count } = computeLiquidityRange(values, quantile);
  return count > 0 ? Math.max(1, max) : 1;
}

/**
 * Liquidity range across ALL prices in the loaded buckets (not just the
 * currently visible price rows), so vertically scrolling/zooming the chart
 * never shifts cell colors. The minimum is exact; for very large datasets the
 * high percentile is computed from a deterministic stride sample.
 */
export function computeLoadedLiquidityRange(buckets, quantile = 0.98, sampleLimit = 50_000) {
  const list = Array.isArray(buckets) ? buckets : [];
  const limit = Math.max(100, Math.floor(Number(sampleLimit) || 50_000));
  // Deterministic reservoir sample: periodic strides alias badly when the same
  // price ladder repeats every bucket, so random replacement is used instead.
  let state = 0x9e3779b9;
  const nextRandom = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const sample = [];
  let min = Infinity;
  let count = 0;
  for (const bucket of list) {
    if (!bucket || !Array.isArray(bucket.levels)) continue;
    for (const level of bucket.levels) {
      if (!level) continue;
      const price = Number(level.price);
      if (!Number.isFinite(price) || price <= 0) continue;
      const total = Math.max(0, Number(level.bid) || 0) + Math.max(0, Number(level.ask) || 0);
      if (total <= 0) continue;
      if (total < min) min = total;
      count += 1;
      if (sample.length < limit) {
        sample.push(total);
      } else {
        const replaceIndex = Math.floor(nextRandom() * count);
        if (replaceIndex < limit) sample[replaceIndex] = total;
      }
    }
  }
  if (count === 0) return { min: 0, max: 1, count: 0 };
  const range = computeLiquidityRange(sample, quantile);
  return { min, max: Math.max(min, range.max), count };
}

// Gamma > 1 compresses low/mid liquidity toward the dark end of the ramp so
// only high values reach light blue, yellow and red. The liquidity scale range
// and brightness behavior stay unchanged.
export const LIQUIDITY_GAMMA = 2.2;

/** Map normalized 0..1 liquidity through the nonlinear contrast curve. */
export function liquidityCurve(normalized, gamma = LIQUIDITY_GAMMA) {
  const value = clamp(Number.isFinite(Number(normalized)) ? Number(normalized) : 0, 0, 1);
  const exponent = clamp(Number.isFinite(Number(gamma)) ? Number(gamma) : LIQUIDITY_GAMMA, 0.25, 4);
  return value ** exponent;
}

// Bookmap-like liquidity ramp: minimum detected liquidity is dark blue (never
// black); mid-range levels pass through blue/light blue; heavy levels turn
// yellow and walls turn red. Zero/absent cells are simply not drawn.
const RAMP_STOPS = [
  { t: 0, rgb: [7, 28, 70] }, // dark blue = minimum detected liquidity
  { t: 0.32, rgb: [16, 82, 163] }, // blue
  { t: 0.66, rgb: [45, 155, 224] }, // light blue
  { t: 0.8, rgb: [92, 200, 238] }, // bright light blue
  { t: 0.87, rgb: [248, 218, 54] }, // yellow
  { t: 1, rgb: [238, 48, 40] }, // red = high liquidity
];

/** Map a normalized 0..1 liquidity intensity onto the dark-blue → red ramp. */
export function liquidityRampRgb(t, brightness = 1) {
  const position = clamp(Number.isFinite(Number(t)) ? Number(t) : 0, 0, 1);
  let lower = RAMP_STOPS[0];
  let upper = RAMP_STOPS[RAMP_STOPS.length - 1];
  for (let i = 0; i < RAMP_STOPS.length - 1; i += 1) {
    if (position >= RAMP_STOPS[i].t && position <= RAMP_STOPS[i + 1].t) {
      lower = RAMP_STOPS[i];
      upper = RAMP_STOPS[i + 1];
      break;
    }
  }
  const span = upper.t - lower.t || 1;
  const f = clamp((position - lower.t) / span, 0, 1);
  const gain = clamp(Number.isFinite(Number(brightness)) ? Number(brightness) : 1, 0.1, 3);
  const base = [0, 1, 2].map((index) => (lower.rgb[index] + (upper.rgb[index] - lower.rgb[index]) * f) * gain);
  // Brightness above 100% scales all channels together at full intensity so
  // hue/saturation are preserved (no independent channel clipping to pastel).
  const peak = Math.max(base[0], base[1], base[2]);
  const normalize = peak > 255 ? 255 / peak : 1;
  return base.map((channel) => Math.round(clamp(channel * normalize, 0, 255)));
}

/**
 * Map resting contracts to the liquidity ramp using a detected minimum floor
 * and a high reference. Zero/non-positive liquidity returns transparent black
 * (not drawn by the renderer).
 */
export function liquidityColorRgb(total, reference, brightness = 1, minimum = 0) {
  const value = Number(total);
  const max = Number(reference);
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(max) || max <= 0) return [0, 0, 0];
  const rawMin = Number(minimum);
  const low = clamp(Number.isFinite(rawMin) ? rawMin : 0, 0, max);
  const span = max - low;
  let normalized;
  if (span <= 1e-9) normalized = value >= max ? 0.5 : 0;
  else normalized = clamp((value - low) / span, 0, 1);
  return liquidityRampRgb(liquidityCurve(normalized), brightness);
}

export function rgbCss(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return 'rgb(0, 0, 0)';
  return `rgb(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])})`;
}

/**
 * Aggregate trades into price/time buckets and emit green/red net-delta
 * bubbles. netDelta = aggressive buy contracts - aggressive sell contracts.
 * Bubbles below threshold are omitted; radius grows with |netDelta|.
 */
export function aggregateDeltaBubbles(buckets, options = {}) {
  const source = sortedBuckets(buckets);
  const windowMs = clamp(
    finiteNumber(options.windowMs) !== null && Number(options.windowMs) > 0 ? Number(options.windowMs) : 1000,
    250,
    10_000,
  );
  const threshold = Math.max(
    1,
    finiteNumber(options.threshold) !== null && Number(options.threshold) >= 0 ? Number(options.threshold) : 10,
  );
  const maxRadius = clamp(
    finiteNumber(options.maxRadius) !== null && Number(options.maxRadius) > 0 ? Number(options.maxRadius) : 16,
    2,
    40,
  );
  const minRadius = clamp(
    finiteNumber(options.minRadius) !== null && Number(options.minRadius) >= 0 ? Number(options.minRadius) : 3,
    1,
    maxRadius,
  );

  const aggregated = new Map();
  for (const bucket of source) {
    const windowStart = Math.floor(bucket.timeMs / windowMs) * windowMs;
    for (const cell of bucket.trades) {
      if (!cell) continue;
      const price = finiteNumber(cell.price);
      if (price === null || price <= 0) continue;
      const buy = Math.max(0, Number(cell.buy) || 0);
      const sell = Math.max(0, Number(cell.sell) || 0);
      const unknown = Math.max(0, Number(cell.unknown) || 0);
      const trades = Math.max(0, Number(cell.trades) || 0);
      if (buy + sell + unknown <= 0) continue;
      const key = `${windowStart}|${price}`;
      const entry = aggregated.get(key) ?? {
        windowStartMs: windowStart,
        windowMs,
        price,
        buy: 0,
        sell: 0,
        unknown: 0,
        trades: 0,
      };
      entry.buy += buy;
      entry.sell += sell;
      entry.unknown += unknown;
      entry.trades += trades;
      aggregated.set(key, entry);
    }
  }

  const qualifying = [];
  for (const entry of aggregated.values()) {
    const net = entry.buy - entry.sell;
    if (Math.abs(net) < threshold || net === 0) continue;
    qualifying.push({ ...entry, netDelta: net, side: net > 0 ? 'buy' : 'sell', absDelta: Math.abs(net) });
  }
  const maxAbs = qualifying.reduce((max, entry) => Math.max(max, entry.absDelta), 0);
  const scaleRef = Math.max(maxAbs, threshold * 2, 1);
  const bubbles = qualifying.map((entry) => ({
    id: `bubble:${entry.windowStartMs}:${entry.price}`,
    kind: 'bubble',
    side: entry.side,
    timeMs: entry.windowStartMs,
    windowMs: entry.windowMs,
    price: entry.price,
    netDelta: entry.netDelta,
    buy: entry.buy,
    sell: entry.sell,
    unknown: entry.unknown,
    trades: entry.trades,
    radius: minRadius + (maxRadius - minRadius) * Math.sqrt(Math.min(1, entry.absDelta / scaleRef)),
  }));
  return bubbles.sort((a, b) => a.timeMs - b.timeMs || a.price - b.price);
}

function flowAtPrice(bucket, price) {
  if (!Array.isArray(bucket.flow)) return null;
  for (const cell of bucket.flow) {
    if (Math.abs(Number(cell.price) - price) <= EPS) return cell;
  }
  return null;
}

/**
 * Detect stop-like sweep clusters from tick-level aggressive flow plus MBO
 * consumption/replenishment features. Resting stop orders are not published;
 * results are inferred sweep candidates, optionally requiring price rejection.
 */
export function detectStopSweeps(buckets, options = {}) {
  const source = sortedBuckets(buckets);
  const tickSize = finiteNumber(options.tickSize) !== null && Number(options.tickSize) > 0 ? Number(options.tickSize) : 0.25;
  const minContracts = Math.max(1, Number(options.minContracts) || 25);
  const maxContractsRaw = Number(options.maxContracts);
  const maxContracts = Number.isFinite(maxContractsRaw) && maxContractsRaw > 0 ? maxContractsRaw : 0;
  const burstMs = clamp(Number(options.burstMs) > 0 ? Number(options.burstMs) : 1000, 250, 10_000);
  const lookbackMs = clamp(Number(options.lookbackMs) > 0 ? Number(options.lookbackMs) : 60_000, 1000, 3_600_000);
  const minTicks = clamp(Number(options.minTicks) > 0 ? Math.floor(Number(options.minTicks)) : 2, 1, 200);
  const cooldownMs = Math.max(0, Number(options.cooldownMs) >= 0 ? Number(options.cooldownMs) : 2000);
  const rejectTicks = clamp(Number(options.rejectTicks) > 0 ? Number(options.rejectTicks) : 1, 1, 200);
  const rejectWindowMs = Math.max(250, Number(options.rejectWindowMs) > 0 ? Number(options.rejectWindowMs) : 5000);
  const minConsumedRatio = clamp(
    Number(options.minConsumedRatio) >= 0 ? Number(options.minConsumedRatio) : 0.2,
    0,
    1,
  );
  const maxRefillRatio = clamp(
    Number(options.maxRefillRatio) >= 0 ? Number(options.maxRefillRatio) : 0.8,
    0,
    1,
  );
  const rejectedOnly = options.rejectedOnly === true;
  if (source.length === 0) return [];

  const prepared = source.map((bucket, index) => {
    const buyByPrice = new Map();
    const sellByPrice = new Map();
    const anyPrices = [];
    let highest = null;
    let lowest = null;
    for (const cell of bucket.trades) {
      if (!cell) continue;
      const price = normalizePrice(cell.price);
      if (!Number.isFinite(price) || price <= 0) continue;
      const buy = Math.max(0, Number(cell.buy) || 0);
      const sell = Math.max(0, Number(cell.sell) || 0);
      const unknown = Math.max(0, Number(cell.unknown) || 0);
      const total = buy + sell + unknown;
      if (total <= 0) continue;
      anyPrices.push(price);
      if (highest === null || price > highest) highest = price;
      if (lowest === null || price < lowest) lowest = price;
      if (buy > 0) buyByPrice.set(price, (buyByPrice.get(price) ?? 0) + buy);
      if (sell > 0) sellByPrice.set(price, (sellByPrice.get(price) ?? 0) + sell);
    }
    return {
      index,
      bucket,
      timeMs: bucket.timeMs,
      endMs: bucketEndMs(bucket),
      source: bucket.source,
      buyByPrice,
      sellByPrice,
      anyPrices,
      highest,
      lowest,
    };
  });

  const starts = prepared.map((item) => item.timeMs);
  const ends = prepared.map((item) => item.endMs);
  const lowerBound = (values, target, strict) => {
    let lo = 0;
    let hi = values.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (strict ? values[mid] <= target + EPS : values[mid] < target - EPS) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const priorCache = new Map();
  const priorExtremes = (windowStartMs) => {
    const cached = priorCache.get(windowStartMs);
    if (cached) return cached;
    // Last bucket whose end is at or before the sweep window start.
    const hi = lowerBound(ends, windowStartMs, true) - 1;
    let high = null;
    let low = null;
    for (let k = hi; k >= 0; k -= 1) {
      const item = prepared[k];
      if (item.timeMs < windowStartMs - lookbackMs - EPS) break;
      for (const price of item.anyPrices) {
        if (high === null || price > high) high = price;
        if (low === null || price < low) low = price;
      }
    }
    const result = { high, low };
    priorCache.set(windowStartMs, result);
    return result;
  };

  const computeCluster = (side, startMs, endMs, trigger, enforceMaxContracts = true) => {
    const isHigh = side === 'high';
    const zone = new Map();
    let lastVolumeEndMs = null;
    let lastIndex = -1;
    const fromIndex = Math.max(0, lowerBound(starts, startMs, false));
    // Pass 1: cheap trade-volume gate before scanning MBO flow cells.
    for (let index = fromIndex; index < prepared.length; index += 1) {
      const item = prepared[index];
      if (item.timeMs < startMs - EPS) continue;
      if (item.timeMs >= endMs - EPS) break;
      if (item.source !== 'mbo') return null;
      lastIndex = index;
      const volumeByPrice = isHigh ? item.buyByPrice : item.sellByPrice;
      let contributed = false;
      for (const [price, volume] of volumeByPrice) {
        const beyond = isHigh ? price > trigger + EPS : price < trigger - EPS;
        if (!beyond) continue;
        zone.set(price, (zone.get(price) ?? 0) + volume);
        contributed = true;
      }
      if (contributed) lastVolumeEndMs = item.endMs;
    }
    if (lastIndex < fromIndex || zone.size === 0) return null;
    let contracts = 0;
    let extreme = null;
    for (const [price, volume] of zone) {
      contracts += volume;
      if (extreme === null) extreme = price;
      else if (isHigh ? price > extreme : price < extreme) extreme = price;
    }
    if (contracts <= 0 || extreme === null) return null;
    const sweptTicks = Math.round((isHigh ? extreme - trigger : trigger - extreme) / tickSize);
    if (sweptTicks < minTicks) return null;
    // The minimum filter is safe to apply before merging (a merged cluster is
    // never smaller). The maximum filter is applied only after merging so a
    // large sweep cannot leak through as its qualifying prefix.
    if (contracts < minContracts) return null;
    if (enforceMaxContracts && maxContracts > 0 && contracts > maxContracts) return null;

    // Pass 2: MBO consumption/replenishment evidence in the sweep zone.
    let consumed = 0;
    let replenished = 0;
    let pulled = 0;
    for (let index = fromIndex; index <= lastIndex; index += 1) {
      const item = prepared[index];
      if (item.timeMs < startMs - EPS) continue;
      if (item.timeMs >= endMs - EPS) break;
      for (const cell of item.bucket.flow) {
        if (!cell) continue;
        const price = normalizePrice(cell.price);
        const beyond = isHigh ? price > trigger + EPS : price < trigger - EPS;
        if (!beyond) continue;
        if (isHigh) {
          consumed += Math.max(0, Number(cell.askConsumed) || 0);
          replenished += Math.max(0, Number(cell.askReplenished) || 0);
          pulled += Math.max(0, Number(cell.askPulled) || 0);
        } else {
          consumed += Math.max(0, Number(cell.bidConsumed) || 0);
          replenished += Math.max(0, Number(cell.bidReplenished) || 0);
          pulled += Math.max(0, Number(cell.bidPulled) || 0);
        }
      }
    }
    const consumedRatio = consumed / Math.max(1, contracts);
    if (consumedRatio + EPS < minConsumedRatio) return null;
    const refillRatio = consumed > 0 ? replenished / consumed : replenished > 0 ? 1 : 0;
    if (refillRatio > maxRefillRatio + EPS) return null;
    return {
      side,
      startTimeMs: startMs,
      endTimeMs: lastVolumeEndMs ?? endMs,
      triggerPrice: trigger,
      price: extreme,
      contracts,
      ticks: sweptTicks,
      consumed,
      replenished,
      pulled,
      consumedRatio,
      refillRatio,
    };
  };

  // Raw sweep windows evaluated at every bucket end.
  const raw = [];
  for (let i = 0; i < prepared.length; i += 1) {
    const endItem = prepared[i];
    const windowEnd = endItem.endMs;
    const windowStartLimit = windowEnd - burstMs;
    const windowItems = [];
    for (let j = i; j >= 0; j -= 1) {
      const candidate = prepared[j];
      if (candidate.endMs <= windowStartLimit + EPS) break;
      windowItems.unshift(candidate);
    }
    if (windowItems.length === 0) continue;
    if (windowItems.some((item) => item.source !== 'mbo')) continue;
    const startMs = windowItems[0].timeMs;
    const { high: priorHigh, low: priorLow } = priorExtremes(startMs);
    for (const side of ['high', 'low']) {
      const trigger = side === 'high' ? priorHigh : priorLow;
      if (trigger === null || !Number.isFinite(trigger)) continue;
      const computed = computeCluster(side, startMs, windowEnd, trigger, false);
      if (computed) raw.push(computed);
    }
  }

  // Merge overlapping windows for the same sweep into single clusters.
  const merged = [];
  for (const side of ['high', 'low']) {
    const sideRaw = raw.filter((item) => item.side === side).sort((a, b) => a.startTimeMs - b.startTimeMs || a.endTimeMs - b.endTimeMs);
    let current = null;
    for (const item of sideRaw) {
      if (!current) {
        current = { side, startTimeMs: item.startTimeMs, endTimeMs: item.endTimeMs, triggerPrice: item.triggerPrice };
        continue;
      }
      if (item.startTimeMs < current.endTimeMs - EPS) {
        current.endTimeMs = Math.max(current.endTimeMs, item.endTimeMs);
      } else {
        merged.push(current);
        current = { side, startTimeMs: item.startTimeMs, endTimeMs: item.endTimeMs, triggerPrice: item.triggerPrice };
      }
    }
    if (current) merged.push(current);
  }

  const clusters = [];
  for (const item of merged) {
    const computed = computeCluster(item.side, item.startTimeMs, item.endTimeMs, item.triggerPrice);
    if (computed) clusters.push(computed);
  }
  clusters.sort((a, b) => a.endTimeMs - b.endTimeMs || a.startTimeMs - b.startTimeMs);
  const accepted = [];
  for (const cluster of clusters) {
    const previous = [...accepted].reverse().find((entry) => entry.side === cluster.side);
    if (previous && cluster.startTimeMs < previous.endTimeMs + cooldownMs - EPS) continue;
    const rejected = isRejected(cluster, prepared, tickSize, rejectTicks, rejectWindowMs);
    if (rejectedOnly && !rejected) continue;
    accepted.push(cluster);
  }

  const markers = accepted.map((cluster) => ({
    id: `stop:${cluster.side}:${Math.round(cluster.startTimeMs)}:${normalizePrice(cluster.triggerPrice)}`,
    kind: 'stop',
    side: cluster.side,
    status: cluster._rejected ? 'rejected' : 'sweep',
    rejected: cluster._rejected === true,
    timeMs: cluster.endTimeMs,
    startTimeMs: cluster.startTimeMs,
    endTimeMs: cluster.endTimeMs,
    price: cluster.price,
    triggerPrice: cluster.triggerPrice,
    contracts: cluster.contracts,
    ticks: cluster.ticks,
    consumed: cluster.consumed,
    replenished: cluster.replenished,
    pulled: cluster.pulled,
    consumedRatio: cluster.consumedRatio,
    refillRatio: cluster.refillRatio,
    source: 'mbo',
  }));
  markers.sort((a, b) => a.timeMs - b.timeMs || a.price - b.price);
  return markers;
}

function isRejected(cluster, prepared, tickSize, rejectTicks, rejectWindowMs) {
  const isHigh = cluster.side === 'high';
  const target =
    (isHigh ? cluster.price : cluster.price) + (isHigh ? -1 : 1) * rejectTicks * tickSize;
  for (const item of prepared) {
    if (item.endMs <= cluster.endTimeMs + EPS) continue;
    if (item.timeMs > cluster.endTimeMs + rejectWindowMs + EPS) break;
    for (const price of item.anyPrices) {
      if (isHigh ? price <= target + EPS : price >= target - EPS) {
        cluster._rejected = true;
        return true;
      }
    }
  }
  cluster._rejected = false;
  return false;
}

/**
 * Detect iceberg-like replenishment candidates from MBO per-level consumption
 * and refill-cycle features. Hidden sizes are not published; markers are
 * inferred from repeated consumed-then-replenished cycles near the touch.
 */
export function detectIcebergs(buckets, options = {}) {
  const source = sortedBuckets(buckets);
  const tickSize = finiteNumber(options.tickSize) !== null && Number(options.tickSize) > 0 ? Number(options.tickSize) : 0.25;
  const minCycles = clamp(Number(options.minCycles) > 0 ? Math.floor(Number(options.minCycles)) : 3, 1, 100);
  const minAbsorbed = Math.max(1, Number(options.minAbsorbed) || 50);
  const maxPullRatio = clamp(
    Number(options.maxPullRatio) >= 0 ? Number(options.maxPullRatio) : 0.6,
    0,
    1,
  );
  const maxDistanceTicks = clamp(
    Number(options.maxDistanceTicks) >= 0 ? Math.floor(Number(options.maxDistanceTicks)) : 2,
    0,
    50,
  );
  const activeTimeoutMs = Math.max(1000, Number(options.activeTimeoutMs) || 15_000);
  if (source.length === 0) return [];

  const active = new Map();
  const markers = new Map();
  let latestEndMs = source.length ? bucketEndMs(source[source.length - 1]) : 0;

  const finish = (key, state, endMs) => {
    active.delete(key);
    if (!state.marker) return;
    state.marker.status = 'ended';
    state.marker.endTimeMs = endMs;
  };
  const finishAll = (endMsFor) => {
    for (const [key, state] of [...active.entries()]) finish(key, state, endMsFor(state));
  };
  const pullRatioOf = (state) => {
    const denom = state.absorbed + state.pulled;
    return denom > 0 ? state.pulled / denom : 0;
  };
  const syncMarker = (state, bucketEnd) => {
    const pullRatio = pullRatioOf(state);
    const qualified =
      state.cycles >= minCycles && state.absorbed >= minAbsorbed && pullRatio <= maxPullRatio + EPS;
    if (!qualified) return;
    state.marker = state.marker ?? {
      id: `iceberg:${state.side}:${normalizePrice(state.price)}:${Math.round(state.startMs)}`,
      kind: 'iceberg',
      side: state.side,
      status: 'active',
      startTimeMs: state.startMs,
      lastUpdateMs: bucketEnd,
      price: state.price,
      absorbed: 0,
      replenished: 0,
      cycles: 0,
      pulled: 0,
      pullRatio: 0,
      maxVisible: 0,
      source: 'mbo',
    };
    state.marker.status = 'active';
    state.marker.lastUpdateMs = bucketEnd;
    state.marker.endTimeMs = undefined;
    state.marker.absorbed = state.absorbed;
    state.marker.replenished = state.replenished;
    state.marker.cycles = state.cycles;
    state.marker.pulled = state.pulled;
    state.marker.pullRatio = pullRatio;
    state.marker.maxVisible = state.maxVisible;
    delete state.marker.endTimeMs;
    markers.set(state.marker.id, state.marker);
  };

  for (const bucket of source) {
    const bucketEnd = bucketEndMs(bucket);
    latestEndMs = bucketEnd;
    if (bucket.source !== 'mbo') {
      finishAll((state) => state.lastActivityMs || bucket.timeMs);
      continue;
    }
    const bestBid = bucket.levels.reduce((best, level) => (Number(level.bid) > 0 && (best === null || level.price > best) ? level.price : best), null);
    const bestAsk = bucket.levels.reduce((best, level) => (Number(level.ask) > 0 && (best === null || level.price < best) ? level.price : best), null);

    for (const cell of bucket.flow) {
      if (!cell) continue;
      const price = normalizePrice(cell.price);
      if (!Number.isFinite(price) || price <= 0) continue;
      const bidActivity =
        (Number(cell.bidConsumed) || 0) + (Number(cell.bidReplenished) || 0) + (Number(cell.bidPulled) || 0) + (Number(cell.bidCycles) || 0);
      const askActivity =
        (Number(cell.askConsumed) || 0) + (Number(cell.askReplenished) || 0) + (Number(cell.askPulled) || 0) + (Number(cell.askCycles) || 0);
      for (const side of ['buy', 'sell']) {
        if (side === 'buy' ? bidActivity <= 0 : askActivity <= 0) continue;
        const key = `${side}:${price}`;
        let state = active.get(key);
        if (!state) {
          state = {
            side,
            price,
            startMs: bucket.timeMs,
            lastActivityMs: bucketEnd,
            absorbed: 0,
            replenished: 0,
            cycles: 0,
            pulled: 0,
            maxVisible: 0,
            marker: null,
          };
          active.set(key, state);
        }
        if (side === 'buy') {
          state.absorbed += Math.max(0, Number(cell.bidConsumed) || 0);
          state.replenished += Math.max(0, Number(cell.bidReplenished) || 0);
          state.cycles += Math.max(0, Number(cell.bidCycles) || 0);
          state.pulled += Math.max(0, Number(cell.bidPulled) || 0);
        } else {
          state.absorbed += Math.max(0, Number(cell.askConsumed) || 0);
          state.replenished += Math.max(0, Number(cell.askReplenished) || 0);
          state.cycles += Math.max(0, Number(cell.askCycles) || 0);
          state.pulled += Math.max(0, Number(cell.askPulled) || 0);
        }
        const level = bucket.levels.find((entry) => Math.abs(Number(entry.price) - price) <= EPS);
        if (level) {
          const visible = side === 'buy' ? Math.max(0, Number(level.bid) || 0) : Math.max(0, Number(level.ask) || 0);
          state.maxVisible = Math.max(state.maxVisible, visible);
        }
        state.lastActivityMs = bucketEnd;
        syncMarker(state, bucketEnd);
      }
    }

    // Price trading through the level or the level drifting away from the
    // touch ends the candidate after this bucket.
    const anyPrices = [];
    for (const cell of bucket.trades) {
      if (!cell) continue;
      const price = Number(cell.price);
      const volume = (Number(cell.buy) || 0) + (Number(cell.sell) || 0) + (Number(cell.unknown) || 0);
      if (Number.isFinite(price) && price > 0 && volume > 0) anyPrices.push(price);
    }
    for (const [key, state] of [...active.entries()]) {
      let ended = false;
      if (bucketEnd - state.lastActivityMs > activeTimeoutMs - EPS) ended = true;
      if (state.side === 'buy') {
        if (bestBid !== null && state.price < bestBid - (maxDistanceTicks + 0.5) * tickSize - EPS) ended = true;
        if (anyPrices.some((price) => price < state.price - tickSize / 2 - EPS)) ended = true;
      } else {
        if (bestAsk !== null && state.price > bestAsk + (maxDistanceTicks + 0.5) * tickSize + EPS) ended = true;
        if (anyPrices.some((price) => price > state.price + tickSize / 2 + EPS)) ended = true;
      }
      if (ended) finish(key, state, state.lastActivityMs || bucket.timeMs);
    }
  }

  // Candidates active at the end of the data are ended unless their last
  // activity is still recent.
  for (const [key, state] of [...active.entries()]) {
    if (latestEndMs - state.lastActivityMs > activeTimeoutMs + EPS) {
      finish(key, state, state.lastActivityMs);
    }
  }
  return [...markers.values()].sort((a, b) => a.startTimeMs - b.startTimeMs || a.price - b.price);
}

/** Convenience wrapper for the renderer. */
export function buildHeatmapSignals(buckets, settings = {}, instrument = null) {
  const tickSize = Number(instrument?.tickSize) > 0 ? Number(instrument.tickSize) : 0.25;
  const bubbles = settings.showBubbles !== false
    ? aggregateDeltaBubbles(buckets, {
        windowMs: Number(settings.bubbleWindowMs) || 1000,
        threshold: Number(settings.bubbleMinContracts) || 10,
      })
    : [];
  const stops = settings.showStops !== false
    ? detectStopSweeps(buckets, {
        tickSize,
        minContracts: Number(settings.stopMinContracts) || 25,
        maxContracts: Number(settings.stopMaxContracts) || 0,
        burstMs: Number(settings.stopBurstMs) || 1000,
        lookbackMs: (Number(settings.stopLookbackSec) || 60) * 1000,
        minTicks: Number(settings.stopMinTicks) || 2,
        rejectedOnly: settings.stopRejectedOnly === true,
      })
    : [];
  const icebergs = settings.showIcebergs !== false
    ? detectIcebergs(buckets, {
        tickSize,
        minCycles: Number(settings.icebergMinCycles) || 3,
        minAbsorbed: Number(settings.icebergMinAbsorbed) || 50,
        maxDistanceTicks: Number(settings.icebergMaxDistanceTicks),
      })
    : [];
  return { bubbles, stops, icebergs };
}

/** Best bid/ask and a price reference for each bucket (used for depth clipping). */
export function analyzeBucketReference(buckets, tickSize = 0.25) {
  const refs = new Map();
  let lastTradePrice = null;
  for (const bucket of sortedBuckets(buckets)) {
    let bestBid = null;
    let bestAsk = null;
    for (const level of bucket.levels) {
      if (!level) continue;
      const price = Number(level.price);
      if (!Number.isFinite(price) || price <= 0) continue;
      if (Number(level.bid) > 0 && (bestBid === null || price > bestBid)) bestBid = price;
      if (Number(level.ask) > 0 && (bestAsk === null || price < bestAsk)) bestAsk = price;
    }
    for (const cell of bucket.trades) {
      const volume = (Number(cell.buy) || 0) + (Number(cell.sell) || 0) + (Number(cell.unknown) || 0);
      if (volume > 0 && Number(cell.price) > 0) lastTradePrice = Number(cell.price);
    }
    let ref = null;
    if (bestBid !== null && bestAsk !== null) ref = (bestBid + bestAsk) / 2;
    else if (bestBid !== null) ref = bestBid;
    else if (bestAsk !== null) ref = bestAsk;
    else if (lastTradePrice !== null) ref = lastTradePrice;
    refs.set(bucket.timeMs, {
      bestBid,
      bestAsk,
      mid: bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null,
      ref,
      lastTradePrice,
    });
  }
  return refs;
}

/**
 * Plan an older-history page request for the current viewport. Short pages keep
 * 1-second columns; wide zoomed-out views ask the server for coarser columns
 * (5 s / 15 s) so filling a large time span stays compact.
 */
export function planHeatmapHistoryRequest(options = {}) {
  const maxSpan = clamp(
    finiteNumber(options.maxViewMs) !== null && Number(options.maxViewMs) > 0
      ? Number(options.maxViewMs)
      : HEATMAP_MAX_VIEW_MS,
    60_000,
    HEATMAP_MAX_VIEW_MS,
  );
  const historyMs = clamp(
    finiteNumber(options.historyMs) !== null && Number(options.historyMs) > 0
      ? Number(options.historyMs)
      : 15 * 60_000,
    60_000,
    maxSpan,
  );
  const neededMs = Math.max(0, finiteNumber(options.neededMs) ?? 0);
  // Keep one full default history page of margin beyond the left edge so a
  // zoomed-out follow view does not re-request history every few seconds.
  const bufferMs = Math.max(0, finiteNumber(options.bufferMs) ?? 15 * 60_000);
  const limitMs = Math.round(clamp(Math.max(historyMs, neededMs + bufferMs), 60_000, maxSpan));
  let targetMs = 1000;
  if (limitMs > 60 * 60_000) targetMs = 15_000;
  else if (limitMs > 20 * 60_000) targetMs = 5000;
  return { limitMs, targetMs };
}

/**
 * Aggregate heatmap buckets into wider columns (levels use the last bucket in
 * the group; trades/flow are summed). Keeps an `_live` marker so the client can
 * compact only live 250 ms columns while leaving recorded history untouched.
 */
export function aggregateHeatmapBuckets(buckets, targetMs) {
  const width = Math.max(250, Math.floor(finiteNumber(targetMs) ?? 1000));
  const sorted = sortedBuckets(buckets);
  if (sorted.length === 0) return [];
  if (width <= 250) {
    return sorted.map((bucket) => ({
      ...bucket,
      levels: bucket.levels.map((level) => ({ ...level })),
      trades: bucket.trades.map((cell) => ({ ...cell })),
      flow: bucket.flow.map((cell) => ({ ...cell })),
    }));
  }
  const out = [];
  let group = [];
  let groupKey = NaN;
  let groupEnd = -Infinity;
  const flush = () => {
    if (group.length === 0) return;
    const first = group[0];
    const last = group[group.length - 1];
    const alignedStart = Math.floor(first.timeMs / width) * width;
    const startMs = Math.abs(first.timeMs - alignedStart) <= 1 ? alignedStart : first.timeMs;
    const tradeMap = new Map();
    const flowMap = new Map();
    let lastTradePrice = null;
    for (const bucket of group) {
      if (Number.isFinite(Number(bucket.lastTradePrice)) && Number(bucket.lastTradePrice) > 0) {
        lastTradePrice = Number(bucket.lastTradePrice);
      }
      for (const cell of bucket.trades) {
        if (!cell) continue;
        const entry = tradeMap.get(cell.price) ?? { price: cell.price, buy: 0, sell: 0, unknown: 0, trades: 0 };
        entry.buy += Number(cell.buy) || 0;
        entry.sell += Number(cell.sell) || 0;
        entry.unknown += Number(cell.unknown) || 0;
        entry.trades += Number(cell.trades) || 0;
        tradeMap.set(cell.price, entry);
      }
      for (const cell of bucket.flow) {
        if (!cell) continue;
        const entry = flowMap.get(cell.price) ?? {
          price: cell.price,
          bidConsumed: 0,
          bidReplenished: 0,
          bidPulled: 0,
          bidCycles: 0,
          askConsumed: 0,
          askReplenished: 0,
          askPulled: 0,
          askCycles: 0,
        };
        entry.bidConsumed += Number(cell.bidConsumed) || 0;
        entry.bidReplenished += Number(cell.bidReplenished) || 0;
        entry.bidPulled += Number(cell.bidPulled) || 0;
        entry.bidCycles += Number(cell.bidCycles) || 0;
        entry.askConsumed += Number(cell.askConsumed) || 0;
        entry.askReplenished += Number(cell.askReplenished) || 0;
        entry.askPulled += Number(cell.askPulled) || 0;
        entry.askCycles += Number(cell.askCycles) || 0;
        flowMap.set(cell.price, entry);
      }
    }
    const lastDuration = Number.isFinite(Number(last.durationMs)) && Number(last.durationMs) > 0 ? Number(last.durationMs) : 250;
    const live = group.some((bucket) => bucket._live === true);
    out.push({
      timeMs: startMs,
      durationMs: Math.max(1, last.timeMs + lastDuration - startMs),
      source: last.source === 'mbo' ? 'mbo' : 'l2',
      ...(Number.isFinite(Number(last.bandLow)) ? { bandLow: Number(last.bandLow) } : {}),
      ...(Number.isFinite(Number(last.bandHigh)) ? { bandHigh: Number(last.bandHigh) } : {}),
      ...(lastTradePrice !== null ? { lastTradePrice } : {}),
      ...(live ? { _live: true } : {}),
      levels: last.levels.map((level) => ({ ...level })),
      trades: [...tradeMap.values()].sort((a, b) => a.price - b.price),
      flow: last.source === 'mbo' ? [...flowMap.values()].sort((a, b) => a.price - b.price) : [],
    });
    group = [];
  };
  for (const bucket of sorted) {
    const key = Math.floor(bucket.timeMs / width);
    const duration = bucket.durationMs;
    const contiguous = group.length > 0 && bucket.timeMs <= groupEnd + Math.max(1, 125);
    if (group.length > 0 && (key !== groupKey || !contiguous)) flush();
    if (group.length === 0) {
      groupKey = key;
      groupEnd = bucket.timeMs + duration;
    } else {
      groupEnd = Math.max(groupEnd, bucket.timeMs + duration);
    }
    group.push(bucket);
  }
  flush();
  return out;
}

/**
 * Build rendered liquidity levels for each bucket in a time range, carrying
 * forward the last recorded value for a price level whenever that price was
 * outside the bucket's recorded band (i.e. unknown, not genuinely zero).
 * Prices inside the recorded band that are absent are true zeroes and clear
 * any previously carried value. Older buckets without band metadata infer the
 * band from their recorded price span.
 */
export function buildCarriedHeatmapLevels(buckets, options = {}) {
  const priceLow = finiteNumber(options.priceLow);
  const priceHigh = finiteNumber(options.priceHigh);
  const fromTimeMs = finiteNumber(options.fromTimeMs) ?? 0;
  const toTimeMs = finiteNumber(options.toTimeMs) ?? Number.POSITIVE_INFINITY;
  const result = new Map();
  if (priceLow === null || priceHigh === null || priceHigh < priceLow) return result;
  const sorted = sortedBuckets(buckets);
  const lastKnown = new Map();
  const bucketBand = (bucket) => {
    let bandLow = finiteNumber(bucket.bandLow);
    let bandHigh = finiteNumber(bucket.bandHigh);
    if (bandLow !== null && bandHigh !== null && bandHigh >= bandLow) return { bandLow, bandHigh };
    let rawMin = null;
    let rawMax = null;
    for (const level of bucket.levels) {
      if (!level) continue;
      const price = finiteNumber(level.price);
      const total = Math.max(0, Number(level.bid) || 0) + Math.max(0, Number(level.ask) || 0);
      if (price === null || price <= 0 || total <= 0) continue;
      if (rawMin === null || price < rawMin) rawMin = price;
      if (rawMax === null || price > rawMax) rawMax = price;
    }
    if (rawMin !== null && rawMax !== null) return { bandLow: rawMin, bandHigh: rawMax };
    // Legacy empty buckets have no band information: treat as zero within the
    // visible range instead of carrying stale values indefinitely.
    return { bandLow: priceLow, bandHigh: priceHigh };
  };

  // A bucket whose recorded band covers the whole display range resets carry
  // state (inside the band absent = zero), so nothing before the last such
  // bucket before fromTimeMs can affect the result. Skip that prefix.
  let firstIndex = 0;
  let beforeIndex = 0;
  while (beforeIndex < sorted.length && sorted[beforeIndex].timeMs < fromTimeMs) beforeIndex += 1;
  for (let k = beforeIndex - 1; k >= 0; k -= 1) {
    const { bandLow, bandHigh } = bucketBand(sorted[k]);
    if (bandLow <= priceLow + EPS && bandHigh >= priceHigh - EPS) {
      firstIndex = k;
      break;
    }
  }

  for (let index = firstIndex; index < sorted.length; index += 1) {
    const bucket = sorted[index];
    if (bucket.timeMs >= toTimeMs) break;
    const explicit = new Map();
    for (const level of bucket.levels) {
      if (!level) continue;
      const price = finiteNumber(level.price);
      if (price === null || price <= 0) continue;
      const bid = Math.max(0, Number(level.bid) || 0);
      const ask = Math.max(0, Number(level.ask) || 0);
      const total = bid + ask;
      if (total <= 0) continue;
      if (price >= priceLow - EPS && price <= priceHigh + EPS) {
        explicit.set(price, { price, bid, ask, total });
      }
    }
    const { bandLow, bandHigh } = bucketBand(bucket);
    const coversDisplay = bandLow <= priceLow + EPS && bandHigh >= priceHigh - EPS;
    let effective;
    if (coversDisplay) {
      effective = new Map(explicit);
      lastKnown.clear();
      for (const [price, level] of explicit) lastKnown.set(price, level);
    } else {
      effective = new Map(explicit);
      for (const [price, prior] of [...lastKnown]) {
        const insideBand = price >= bandLow - EPS && price <= bandHigh + EPS;
        if (insideBand) {
          if (!explicit.has(price)) lastKnown.delete(price);
          continue;
        }
        if (!explicit.has(price) && price >= priceLow - EPS && price <= priceHigh + EPS) {
          effective.set(price, {
            price: prior.price,
            bid: prior.bid,
            ask: prior.ask,
            total: prior.total,
            carried: true,
          });
        }
      }
      for (const [price, level] of explicit) lastKnown.set(price, level);
    }
    if (bucket.timeMs + bucket.durationMs > fromTimeMs + EPS) {
      result.set(
        bucket.timeMs,
        [...effective.values()].sort((a, b) => a.price - b.price),
      );
    }
  }
  return result;
}

export { clamp as clampHeatmapValue, normalizePrice as normalizeHeatmapPrice, bucketEndMs as heatmapBucketEndMs };
