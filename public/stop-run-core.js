// Pure inferred stop-run estimates for Footprint bars.
//
// Rithmic MBO does not publish resting stop orders. These estimates mark
// aggressive volume traded within a small tick band of a confirmed rotation
// pivot (the extreme of the pivot bar). The count includes all aggressive
// contracts in that band (stop runs plus ordinary breakout flow cannot be
// separated from public market data).

const PRICE_EPSILON = 1e-9;
const DEFAULT_LOOKBACK_BARS = 3;
const DEFAULT_MIN_CONTRACTS = 10;
const DEFAULT_PROXIMITY_TICKS = 4;

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function finitePrice(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clampLookback(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LOOKBACK_BARS;
  return Math.max(1, Math.min(50, n));
}

function clampMinContracts(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_MIN_CONTRACTS;
  return Math.max(1, Math.min(1_000_000, n));
}

function clampProximityTicks(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_PROXIMITY_TICKS;
  return Math.max(1, Math.min(200, n));
}

function priorReference(priorBars) {
  let priorHigh = null;
  let priorLow = null;
  let count = 0;
  for (const bar of Array.isArray(priorBars) ? priorBars : []) {
    if (!bar) continue;
    const high = finitePrice(bar.high);
    const low = finitePrice(bar.low);
    if (high !== null) priorHigh = priorHigh === null ? high : Math.max(priorHigh, high);
    if (low !== null) priorLow = priorLow === null ? low : Math.min(priorLow, low);
    count += 1;
  }
  if (count === 0 || priorHigh === null || priorLow === null) return null;
  return { priorHigh, priorLow, lookbackBars: count };
}

/**
 * Raw diagnostic: evaluate an own-bar sweep against prior bars.
 *
 * Upper sweep (short stops): bar.high > priorHigh; contracts = sum(askVolume
 * for cells strictly above priorHigh). Lower sweep is symmetric. The display
 * path uses `evaluatePivotStopRun`, which restricts the count to the tick band
 * around the confirmed rotation pivot.
 */
export function evaluateBarStopRuns(bar, priorBars, options = {}) {
  if (!bar || typeof bar !== 'object') return null;
  const reference = priorReference(priorBars);
  if (!reference) return null;
  const minContracts = clampMinContracts(options.minContracts ?? DEFAULT_MIN_CONTRACTS);
  const rejectedOnly = options.rejectedOnly === true;
  const high = finitePrice(bar.high);
  const low = finitePrice(bar.low);
  const close = finitePrice(bar.close);
  const cells = Array.isArray(bar.cells) ? bar.cells : [];

  const buildSide = (side, triggerPrice, extremePrice, contracts, baseRejected, mboExhausted) => {
    if (contracts < minContracts) return null;
    const rejected = Boolean(baseRejected || mboExhausted);
    if (rejectedOnly && !rejected) return null;
    return {
      side,
      triggerPrice,
      extremePrice,
      contracts,
      rejected,
      mboExhausted: Boolean(mboExhausted),
      lookbackBars: reference.lookbackBars,
    };
  };

  let upper = null;
  if (high !== null && high > reference.priorHigh + PRICE_EPSILON) {
    let contracts = 0;
    let maxPrice = high;
    for (const cell of cells) {
      const price = finitePrice(cell?.price);
      if (price === null || price <= reference.priorHigh + PRICE_EPSILON) continue;
      contracts += Math.max(0, num(cell.askVolume));
      if (price > maxPrice) maxPrice = price;
    }
    const baseRejected = close !== null && close <= reference.priorHigh + PRICE_EPSILON;
    upper = buildSide(
      'upper',
      reference.priorHigh,
      maxPrice,
      Math.round(contracts),
      baseRejected,
      options.upperMboExhaustion === true,
    );
  }

  let lower = null;
  if (low !== null && low < reference.priorLow - PRICE_EPSILON) {
    let contracts = 0;
    let minPrice = low;
    for (const cell of cells) {
      const price = finitePrice(cell?.price);
      if (price === null || price >= reference.priorLow - PRICE_EPSILON) continue;
      contracts += Math.max(0, num(cell.bidVolume));
      if (price < minPrice) minPrice = price;
    }
    const baseRejected = close !== null && close >= reference.priorLow - PRICE_EPSILON;
    lower = buildSide(
      'lower',
      reference.priorLow,
      minPrice,
      Math.round(contracts),
      baseRejected,
      options.lowerMboExhaustion === true,
    );
  }

  if (!upper && !lower) return null;
  return {
    ...(upper ? { upper } : {}),
    ...(lower ? { lower } : {}),
  };
}

/** Direction of a rotation bar ('up' / 'down'), falling back to close vs open. */
export function rotationDirection(bar) {
  if (!bar) return null;
  if (bar.direction === 'up' || bar.direction === 'down') return bar.direction;
  const open = finitePrice(bar.open);
  const close = finitePrice(bar.close);
  if (open !== null && close !== null) {
    if (close < open) return 'down';
    if (close > open) return 'up';
  }
  return null;
}

/**
 * Evaluate a pivot stop estimate on `pivotBar` only when `nextBar` confirms a
 * rotation back against it:
 * - upper sweep (short stops at the pivot high) requires nextBar direction down
 * - lower sweep (long stops at the pivot low) requires nextBar direction up
 *
 * The count includes only aggressive volume within `proximityTicks` of the
 * pivot extreme (askVolume in [high - N*tick, high] for upper; bidVolume in
 * [low, low + N*tick] for lower) that also traded beyond the prior lookback
 * high/low. The estimate is attached to the pivot bar (not the rotation bar).
 */
export function evaluatePivotStopRun(pivotBar, nextBar, priorBars, options = {}) {
  if (!pivotBar || !nextBar) return null;
  if (
    pivotBar.sessionKey &&
    nextBar.sessionKey &&
    pivotBar.sessionKey !== nextBar.sessionKey
  ) {
    return null;
  }
  const rotation = rotationDirection(nextBar);
  if (rotation !== 'up' && rotation !== 'down') return null;
  const tickSize = Number(options.tickSize);
  if (!Number.isFinite(tickSize) || tickSize <= 0) return null;
  const reference = priorReference(priorBars);
  if (!reference) return null;

  const minContracts = clampMinContracts(options.minContracts ?? DEFAULT_MIN_CONTRACTS);
  const rejectedOnly = options.rejectedOnly === true;
  const proximityTicks = clampProximityTicks(options.proximityTicks ?? DEFAULT_PROXIMITY_TICKS);
  const high = finitePrice(pivotBar.high);
  const low = finitePrice(pivotBar.low);
  const nextClose = finitePrice(nextBar.close);
  const cells = Array.isArray(pivotBar.cells) ? pivotBar.cells : [];

  const buildSide = (
    side,
    triggerPrice,
    extremePrice,
    proximityBoundary,
    contracts,
    baseRejected,
    mboExhausted,
  ) => {
    if (contracts < minContracts) return null;
    const rejected = Boolean(baseRejected || mboExhausted);
    if (rejectedOnly && !rejected) return null;
    return {
      side,
      triggerPrice,
      extremePrice,
      proximityTicks,
      proximityBoundary,
      contracts,
      rejected,
      mboExhausted: Boolean(mboExhausted),
      rotated: true,
      sweepBarSeq: pivotBar.seq,
      rotationBarSeq: nextBar.seq,
      lookbackBars: reference.lookbackBars,
    };
  };

  let upper = null;
  if (rotation === 'down' && high !== null && high > reference.priorHigh + PRICE_EPSILON) {
    const boundary = high - proximityTicks * tickSize;
    let contracts = 0;
    for (const cell of cells) {
      const price = finitePrice(cell?.price);
      if (price === null) continue;
      if (price <= reference.priorHigh + PRICE_EPSILON) continue;
      if (price < boundary - PRICE_EPSILON) continue;
      if (price > high + PRICE_EPSILON) continue;
      contracts += Math.max(0, num(cell.askVolume));
    }
    const baseRejected = nextClose !== null && nextClose <= reference.priorHigh + PRICE_EPSILON;
    upper = buildSide(
      'upper',
      reference.priorHigh,
      high,
      boundary,
      Math.round(contracts),
      baseRejected,
      options.upperMboExhaustion === true,
    );
  }

  let lower = null;
  if (rotation === 'up' && low !== null && low < reference.priorLow - PRICE_EPSILON) {
    const boundary = low + proximityTicks * tickSize;
    let contracts = 0;
    for (const cell of cells) {
      const price = finitePrice(cell?.price);
      if (price === null) continue;
      if (price >= reference.priorLow - PRICE_EPSILON) continue;
      if (price > boundary + PRICE_EPSILON) continue;
      if (price < low - PRICE_EPSILON) continue;
      contracts += Math.max(0, num(cell.bidVolume));
    }
    const baseRejected = nextClose !== null && nextClose >= reference.priorLow - PRICE_EPSILON;
    lower = buildSide(
      'lower',
      reference.priorLow,
      low,
      boundary,
      Math.round(contracts),
      baseRejected,
      options.lowerMboExhaustion === true,
    );
  }

  if (!upper && !lower) return null;
  return {
    ...(upper ? { upper } : {}),
    ...(lower ? { lower } : {}),
  };
}

/**
 * Compute rotation-confirmed pivot stop estimates for chronological footprint bars.
 *
 * By default (`rotationOnly !== false`) a pivot bar `i` receives an estimate
 * only when bar `i+1` rotates in the opposite direction, and the estimate is
 * keyed by the pivot bar's seq. When `rotationOnly: false` the legacy own-bar
 * sweep behavior is returned keyed by each bar's seq (raw diagnostics).
 *
 * Options:
 * - lookbackBars (default 3): prior bars used for prior high/low
 * - minContracts (default 10): minimum contracts per side to emit
 * - rejectedOnly (default false): only emit rejected/exhaustion sweeps
 * - rotationOnly (default true): require opposite rotation confirmation
 * - tickSize: instrument tick size (required for rotation-confirmed pivots)
 * - proximityTicks (default 4): tick band counted inward from the pivot extreme
 * - getMboExhaustion(bar): optional callback returning
 *   `{ upper?: boolean, lower?: boolean, buyerExhaustion?: boolean, sellerExhaustion?: boolean }`
 */
export function computeStopRuns(bars, options = {}) {
  const lookbackBars = clampLookback(options.lookbackBars ?? DEFAULT_LOOKBACK_BARS);
  const rotationOnly = options.rotationOnly !== false;
  const sorted = (Array.isArray(bars) ? bars : [])
    .filter((bar) => bar && Number.isFinite(Number(bar.seq)))
    .slice()
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  const result = new Map();
  const mboFor = (bar) => {
    if (typeof options.getMboExhaustion !== 'function') return null;
    try {
      return options.getMboExhaustion(bar);
    } catch {
      return null;
    }
  };

  if (!rotationOnly) {
    for (let index = 1; index < sorted.length; index += 1) {
      const bar = sorted[index];
      const priorBars = sorted.slice(Math.max(0, index - lookbackBars), index);
      const mbo = mboFor(bar);
      const estimate = evaluateBarStopRuns(bar, priorBars, {
        ...options,
        upperMboExhaustion: Boolean(mbo?.upper ?? mbo?.buyerExhaustion),
        lowerMboExhaustion: Boolean(mbo?.lower ?? mbo?.sellerExhaustion),
      });
      if (estimate) result.set(bar.seq, estimate);
    }
    return result;
  }

  for (let index = 1; index < sorted.length; index += 1) {
    const pivotBar = sorted[index - 1];
    const rotationBar = sorted[index];
    const priorBarsBeforePivot = sorted.slice(
      Math.max(0, index - 1 - lookbackBars),
      index - 1,
    );
    const mbo = mboFor(pivotBar);
    const estimate = evaluatePivotStopRun(pivotBar, rotationBar, priorBarsBeforePivot, {
      ...options,
      upperMboExhaustion: Boolean(mbo?.upper ?? mbo?.buyerExhaustion),
      lowerMboExhaustion: Boolean(mbo?.lower ?? mbo?.sellerExhaustion),
    });
    if (estimate) result.set(pivotBar.seq, estimate);
  }
  return result;
}

/** Human-readable tooltip lines for a stop-run estimate. */
export function describeStopRun(stopRun, options = {}) {
  if (!stopRun) return '';
  const formatPrice =
    typeof options.formatPrice === 'function'
      ? options.formatPrice
      : (value) => String(Number(value.toFixed ? value.toFixed(4) : value));
  const formatContracts =
    typeof options.formatContracts === 'function'
      ? options.formatContracts
      : (value) => String(Math.round(Number(value) || 0));
  const lines = [];
  const describeSide = (label, side) => {
    const kind = side.rotated
      ? side.rejected
        ? 'rejected rotation'
        : 'rotated sweep'
      : side.rejected
        ? 'rejected sweep'
        : 'breakout sweep';
    const sweepBar =
      Number.isFinite(Number(side.sweepBarSeq)) ? ` · pivot bar #${Math.round(Number(side.sweepBarSeq))}` : '';
    const proximity = Number.isFinite(Number(side.proximityTicks))
      ? ` · within ${Math.round(Number(side.proximityTicks))} ticks of pivot`
      : '';
    const mbo = side.mboExhausted ? ' · MBO exhaustion confirmation' : '';
    lines.push(
      `Estimated ${label}: ~${formatContracts(side.contracts)} contracts · pivot ${formatPrice(side.extremePrice)} · trigger ${formatPrice(side.triggerPrice)}${proximity} · ${kind}${sweepBar}${mbo}`,
    );
  };
  if (stopRun.upper) describeSide('short stops (buy stops above)', stopRun.upper);
  if (stopRun.lower) describeSide('long stops (sell stops below)', stopRun.lower);
  if (lines.length > 0) {
    lines.push(
      'Stop estimates are inferred from aggressive volume within a tick band of a confirmed rotation pivot and shown on the pivot bar only after an opposite rotation; resting stops are not published.',
    );
  }
  return lines.join('\n');
}
