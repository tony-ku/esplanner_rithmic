// Pure inferred stop-run estimates for Footprint bars.
//
// Rithmic MBO does not publish resting stop orders. These estimates mark
// aggressive volume that traded through a prior N-bar high/low; the count
// includes all aggressive contracts beyond the trigger (stop runs plus ordinary
// breakout flow cannot be separated from public market data).

const PRICE_EPSILON = 1e-9;
const DEFAULT_LOOKBACK_BARS = 3;
const DEFAULT_MIN_CONTRACTS = 10;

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
 * Evaluate stop-run estimates for one footprint bar against prior bars.
 *
 * Upper sweep (short stops):
 *   bar.high > priorHigh; contracts = sum(askVolume for cells.price > priorHigh)
 * Lower sweep (long stops):
 *   bar.low < priorLow; contracts = sum(bidVolume for cells.price < priorLow)
 *
 * Rejection is `close <= priorHigh` (upper) / `close >= priorLow` (lower) or
 * an optional MBO exhaustion confirmation passed by the caller.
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
 * Evaluate a stop estimate from `sweepBar` and only keep it when `rotationBar`
 * rotates in the opposite direction:
 * - upper sweep -> target rotation bar must be down
 * - lower sweep -> target rotation bar must be up
 *
 * This is the display rule for Footprint bars: stop runs are only meaningful
 * on the rotation back against the sweep, not while a trend keeps extending.
 */
export function evaluateRotatedStopRunForBar(rotationBar, sweepBar, priorBarsBeforeSweep, options = {}) {
  if (!rotationBar || !sweepBar) return null;
  const rotation = rotationDirection(rotationBar);
  if (rotation !== 'up' && rotation !== 'down') return null;
  const raw = evaluateBarStopRuns(sweepBar, priorBarsBeforeSweep, options);
  if (!raw) return null;
  const attached = {};
  if (rotation === 'down' && raw.upper) {
    attached.upper = {
      ...raw.upper,
      rotated: true,
      sweepBarSeq: sweepBar.seq,
    };
  }
  if (rotation === 'up' && raw.lower) {
    attached.lower = {
      ...raw.lower,
      rotated: true,
      sweepBarSeq: sweepBar.seq,
    };
  }
  if (!attached.upper && !attached.lower) return null;
  return attached;
}

/**
 * Compute rotation-confirmed stop-run estimates for chronological footprint bars.
 *
 * By default (`rotationOnly !== false`) a sweep on bar i is attached to bar i+1
 * only when that next bar rotates in the opposite direction (down for upper
 * short-stop sweeps, up for lower long-stop sweeps). When `rotationOnly: false`
 * the legacy own-bar sweep behavior is returned (useful for raw diagnostics).
 *
 * Options:
 * - lookbackBars (default 3): prior bars used for prior high/low
 * - minContracts (default 10): minimum contracts per side to emit
 * - rejectedOnly (default false): only emit rejected/exhaustion sweeps
 * - rotationOnly (default true): require opposite rotation bar confirmation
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
    const rotationBar = sorted[index];
    const sweepBar = sorted[index - 1];
    const priorBarsBeforeSweep = sorted.slice(
      Math.max(0, index - 1 - lookbackBars),
      index - 1,
    );
    const mbo = mboFor(sweepBar);
    const estimate = evaluateRotatedStopRunForBar(rotationBar, sweepBar, priorBarsBeforeSweep, {
      ...options,
      upperMboExhaustion: Boolean(mbo?.upper ?? mbo?.buyerExhaustion),
      lowerMboExhaustion: Boolean(mbo?.lower ?? mbo?.sellerExhaustion),
    });
    if (estimate) result.set(rotationBar.seq, estimate);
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
      Number.isFinite(Number(side.sweepBarSeq)) ? ` · swept bar #${Math.round(Number(side.sweepBarSeq))}` : '';
    const mbo = side.mboExhausted ? ' · MBO exhaustion confirmation' : '';
    lines.push(
      `Estimated ${label}: ~${formatContracts(side.contracts)} contracts · trigger ${formatPrice(side.triggerPrice)} · extreme ${formatPrice(side.extremePrice)} · ${kind}${sweepBar}${mbo}`,
    );
  };
  if (stopRun.upper) describeSide('short stops (buy stops above)', stopRun.upper);
  if (stopRun.lower) describeSide('long stops (sell stops below)', stopRun.lower);
  if (lines.length > 0) {
    lines.push(
      'Stop estimates are inferred from aggressive flow beyond the prior high/low and shown only after an opposite rotation; resting stops are not published.',
    );
  }
  return lines.join('\n');
}
