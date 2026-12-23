// Pure formatting/classification helpers shared by the browser chart and Node tests.

export const CT_TIME_ZONE = 'America/Chicago';

const ctWithSeconds = new Intl.DateTimeFormat('en-US', {
  timeZone: CT_TIME_ZONE,
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

const ctWithoutSeconds = new Intl.DateTimeFormat('en-US', {
  timeZone: CT_TIME_ZONE,
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
});

const ctWithDate = new Intl.DateTimeFormat('en-US', {
  timeZone: CT_TIME_ZONE,
  hourCycle: 'h23',
  weekday: 'short',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function partsFor(formatter, epochSec) {
  const parts = formatter.formatToParts(new Date(epochSec * 1000));
  const get = (type) => {
    const found = parts.find((part) => part.type === type);
    return found ? found.value : '00';
  };
  const hh = get('hour') === '24' ? '00' : get('hour');
  return { hh, mm: get('minute'), ss: get('second'), weekday: get('weekday') };
}

/** epochSec is Unix epoch seconds (UTC). Returns HH:MM or HH:MM:SS in America/Chicago. */
export function formatCT(epochSec, withSeconds = false) {
  if (!Number.isFinite(epochSec)) return '—';
  const parts = partsFor(withSeconds ? ctWithSeconds : ctWithoutSeconds, epochSec);
  return withSeconds ? `${parts.hh}:${parts.mm}:${parts.ss}` : `${parts.hh}:${parts.mm}`;
}

/** epochSec is Unix epoch seconds (UTC). Returns MM/DD HH:MM in America/Chicago. */
export function formatCTDateTime(epochSec) {
  if (!Number.isFinite(epochSec)) return '—';
  const parts = ctWithDate.formatToParts(new Date(epochSec * 1000));
  const get = (type) => {
    const found = parts.find((part) => part.type === type);
    return found ? found.value : '00';
  };
  const hh = get('hour') === '24' ? '00' : get('hour');
  return `${get('month')}/${get('day')} ${hh}:${get('minute')}`;
}

/**
 * Visual session classification in CT: ETH 17:00-08:30 (Sun-Thu evening),
 * RTH 08:30-16:00 weekdays, closed 16:00-17:00 and weekends. Clock-based, not
 * an exchange holiday/half-day calendar.
 */
export function sessionForEpoch(epochSec) {
  if (!Number.isFinite(epochSec)) return { key: 'unknown', label: '—' };
  const { hh, mm, weekday } = partsFor(ctWithDate, epochSec);
  const mins = parseInt(hh, 10) * 60 + parseInt(mm, 10);
  if (weekday === 'Sat') return { key: 'closed', label: 'Closed · Weekend' };
  if (weekday === 'Sun') {
    return mins >= 17 * 60
      ? { key: 'eth', label: 'ETH · Overnight' }
      : { key: 'closed', label: 'Closed · Weekend' };
  }
  if (weekday === 'Fri' && mins >= 16 * 60) return { key: 'closed', label: 'Closed · Weekend' };
  if (mins >= 8 * 60 + 30 && mins < 16 * 60) return { key: 'rth', label: 'RTH · Day Session' };
  if (mins >= 16 * 60 && mins < 17 * 60) return { key: 'closed', label: 'Closed · Globex Break' };
  return { key: 'eth', label: 'ETH · Overnight' };
}

export function formatPriceValue(price, precision = 2) {
  if (price === undefined || price === null || !Number.isFinite(Number(price))) return '—';
  const digits = Number.isInteger(precision) ? Math.max(0, Math.min(12, precision)) : 2;
  return Number(price).toFixed(digits);
}

export function formatSignedPrice(value, precision = 2) {
  if (value === undefined || value === null || !Number.isFinite(Number(value))) return '—';
  const numeric = Number(value);
  const sign = numeric > 0 ? '+' : '';
  return `${sign}${formatPriceValue(numeric, precision)}`;
}

export function formatPercent(value) {
  if (value === undefined || value === null || !Number.isFinite(Number(value))) return '—';
  const numeric = Number(value);
  const sign = numeric > 0 ? '+' : '';
  return `${sign}${numeric.toFixed(2)}%`;
}

let integerFormatter;
export function formatVolume(value) {
  if (value === undefined || value === null || !Number.isFinite(Number(value))) return '—';
  if (!integerFormatter) integerFormatter = new Intl.NumberFormat('en-US');
  return integerFormatter.format(Math.round(Number(value)));
}

/**
 * Change is taken from Rithmic's net_change/percent_change when supplied;
 * otherwise compared with the first chart bar's open.
 */
export function computeChange(lastTrade, firstOpen, lastBarClose) {
  const lastPrice =
    lastTrade && Number.isFinite(Number(lastTrade.price))
      ? Number(lastTrade.price)
      : lastBarClose !== undefined && lastBarClose !== null && Number.isFinite(Number(lastBarClose))
        ? Number(lastBarClose)
        : null;
  if (lastPrice === null) return null;

  if (lastTrade && Number.isFinite(Number(lastTrade.netChange))) {
    const abs = Number(lastTrade.netChange);
    const pct = Number.isFinite(Number(lastTrade.percentChange)) ? Number(lastTrade.percentChange) : null;
    return { lastPrice, abs, pct, baseline: 'rithmic' };
  }

  if (firstOpen !== undefined && firstOpen !== null && Number.isFinite(Number(firstOpen)) && Number(firstOpen) !== 0) {
    const open = Number(firstOpen);
    const abs = lastPrice - open;
    return { lastPrice, abs, pct: (abs / open) * 100, baseline: 'chart' };
  }

  return { lastPrice, abs: null, pct: null, baseline: 'none' };
}

export function buildQuoteView({ lastTrade, quote, instrument, firstOpen, lastBarClose }) {
  const precision = instrument && Number.isInteger(instrument.pricePrecision) ? instrument.pricePrecision : 2;
  const tickSize = instrument && Number.isFinite(Number(instrument.tickSize)) ? Number(instrument.tickSize) : 0;
  const change = computeChange(lastTrade, firstOpen, lastBarClose);
  const lastPrice = change ? change.lastPrice : null;
  const direction = change && change.abs !== null ? (change.abs > 0 ? 'up' : change.abs < 0 ? 'down' : 'flat') : 'flat';

  const bid = quote && quote.bid && Number.isFinite(Number(quote.bid.price)) ? quote.bid : null;
  const ask = quote && quote.ask && Number.isFinite(Number(quote.ask.price)) ? quote.ask : null;

  let spread = null;
  let spreadTicks = null;
  if (bid && ask) {
    spread = Number(ask.price) - Number(bid.price);
    spreadTicks = tickSize > 0 ? Math.round(spread / tickSize) : null;
  }

  const volume = lastTrade && Number.isFinite(Number(lastTrade.cumulativeVolume))
    ? formatVolume(lastTrade.cumulativeVolume)
    : '—';
  const vwap = lastTrade && Number.isFinite(Number(lastTrade.vwap))
    ? `VWAP ${formatPriceValue(lastTrade.vwap, precision)}`
    : 'VWAP —';

  return {
    precision,
    last: formatPriceValue(lastPrice, precision),
    lastClass: direction === 'up' ? 'up' : direction === 'down' ? 'down' : '',
    changeText:
      change && change.abs !== null
        ? change.pct !== null
          ? `${formatSignedPrice(change.abs, precision)} (${formatPercent(change.pct)})`
          : formatSignedPrice(change.abs, precision)
        : '—',
    changeClass: direction === 'up' ? 'up' : direction === 'down' ? 'down' : '',
    bid: bid ? formatPriceValue(bid.price, precision) : '—',
    bidSize: bid && Number.isFinite(Number(bid.size)) ? `size ${formatVolume(bid.size)}` : 'size —',
    ask: ask ? formatPriceValue(ask.price, precision) : '—',
    askSize: ask && Number.isFinite(Number(ask.size)) ? `size ${formatVolume(ask.size)}` : 'size —',
    spread: spread !== null ? formatPriceValue(spread, precision) : '—',
    spreadTicks: spreadTicks !== null ? `${spreadTicks} tick${Math.abs(spreadTicks) === 1 ? '' : 's'}` : '—',
    volume,
    vwap,
    lastPrice,
  };
}

/**
 * Plan the VAH/VAL-only overlay labels. Labels outside the visible price
 * range are omitted; overlapping labels are nudged apart; identical VAH/VAL
 * prices merge into one combined label.
 */
export function layoutLabelEntries(entries, height, minGap, margin) {
  if (entries.length === 0) return [];
  entries.sort((a, b) => a.y - b.y);
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i].y < margin) entries[i].y = margin;
    if (i > 0 && entries[i].y - entries[i - 1].y < minGap) {
      entries[i].y = entries[i - 1].y + minGap;
    }
  }
  const overflow = entries[entries.length - 1].y - (height - margin);
  if (overflow > 0) {
    for (const entry of entries) entry.y -= overflow;
  }
  if (entries[0].y < margin) {
    const lift = margin - entries[0].y;
    for (const entry of entries) entry.y += lift;
  }
  return entries.map((entry) => ({ ...entry, y: Math.round(entry.y * 10) / 10 }));
}

export function planValueAreaLabels({
  vah,
  val,
  yVah,
  yVal,
  height,
  precision = 2,
  minGap = 14,
  margin = 4,
  partial = false,
}) {
  const inside = (price, y) =>
    price !== null &&
    price !== undefined &&
    Number.isFinite(Number(price)) &&
    y !== null &&
    y !== undefined &&
    Number.isFinite(Number(y)) &&
    y >= margin &&
    y <= height - margin;
  const showVah = inside(vah, yVah);
  const showVal = inside(val, yVal);
  if (!showVah && !showVal) return [];
  const suffix = partial ? '*' : '';

  if (showVah && showVal && Number(vah) === Number(val)) {
    return [
      {
        kind: 'both',
        price: Number(vah),
        y: Math.round(((Number(yVah) + Number(yVal)) / 2) * 10) / 10,
        text: `VAH/VAL ${formatPriceValue(vah, precision)}${suffix}`,
      },
    ];
  }

  const entries = [];
  if (showVah) {
    entries.push({
      kind: 'vah',
      price: Number(vah),
      y: Number(yVah),
      text: `VAH ${formatPriceValue(vah, precision)}${suffix}`,
    });
  }
  if (showVal) {
    entries.push({
      kind: 'val',
      price: Number(val),
      y: Number(yVal),
      text: `VAL ${formatPriceValue(val, precision)}${suffix}`,
    });
  }
  return layoutLabelEntries(entries, height, minGap, margin);
}

/**
 * Plan current VAH/VAL labels plus prior-session VPOC/VAH/VAL labels in one
 * collision-free right-edge stack.
 */
export function planValueAreaOverlayLabels({
  vah,
  val,
  yVah,
  yVal,
  previous = null,
  yPrevious = null,
  height,
  precision = 2,
  minGap = 14,
  margin = 4,
  partial = false,
}) {
  const inside = (price, y) =>
    price !== null &&
    price !== undefined &&
    Number.isFinite(Number(price)) &&
    y !== null &&
    y !== undefined &&
    Number.isFinite(Number(y)) &&
    y >= margin &&
    y <= height - margin;

  const entries = [];
  const suffix = partial ? '*' : '';
  const showVah = inside(vah, yVah);
  const showVal = inside(val, yVal);
  if (showVah && showVal && Number(vah) === Number(val)) {
    entries.push({
      kind: 'both',
      price: Number(vah),
      y: (Number(yVah) + Number(yVal)) / 2,
      text: `VAH/VAL ${formatPriceValue(vah, precision)}${suffix}`,
    });
  } else {
    if (showVah) {
      entries.push({
        kind: 'vah',
        price: Number(vah),
        y: Number(yVah),
        text: `VAH ${formatPriceValue(vah, precision)}${suffix}`,
      });
    }
    if (showVal) {
      entries.push({
        kind: 'val',
        price: Number(val),
        y: Number(yVal),
        text: `VAL ${formatPriceValue(val, precision)}${suffix}`,
      });
    }
  }

  if (previous && typeof previous === 'object' && yPrevious && typeof yPrevious === 'object') {
    const prevSuffix = previous.complete === false ? '*' : '';
    const pVpoc = previous.vpoc;
    const pVah = previous.vah;
    const pVal = previous.val;
    const yVpoc = yPrevious.vpoc;
    const yPrevVah = yPrevious.vah;
    const yPrevVal = yPrevious.val;
    if (inside(pVpoc, yVpoc)) {
      entries.push({
        kind: 'prev-vpoc',
        price: Number(pVpoc),
        y: Number(yVpoc),
        text: `prev VPOC ${formatPriceValue(pVpoc, precision)}${prevSuffix}`,
      });
    }
    const showPrevVah = inside(pVah, yPrevVah);
    const showPrevVal = inside(pVal, yPrevVal);
    if (showPrevVah && showPrevVal && Number(pVah) === Number(pVal)) {
      entries.push({
        kind: 'prev-both',
        price: Number(pVah),
        y: (Number(yPrevVah) + Number(yPrevVal)) / 2,
        text: `prev VAH/VAL ${formatPriceValue(pVah, precision)}${prevSuffix}`,
      });
    } else {
      if (showPrevVah) {
        entries.push({
          kind: 'prev-vah',
          price: Number(pVah),
          y: Number(yPrevVah),
          text: `prev VAH ${formatPriceValue(pVah, precision)}${prevSuffix}`,
        });
      }
      if (showPrevVal) {
        entries.push({
          kind: 'prev-val',
          price: Number(pVal),
          y: Number(yPrevVal),
          text: `prev VAL ${formatPriceValue(pVal, precision)}${prevSuffix}`,
        });
      }
    }
  }
  return layoutLabelEntries(entries, height, minGap, margin);
}

/**
 * Plan right-edge labels for ETH/RTH session levels, Initial Balance, and
 * Full VWAP. Labels outside the visible price range are omitted; the result is
 * collision-nudged so the caller can re-run layoutLabelEntries after merging
 * these with the existing VAH/VAL and prior-session labels.
 */
export function planSessionLevelLabels({
  eth = null,
  rth = null,
  fullVwap = null,
  priceToY,
  height,
  precision = 2,
  minGap = 14,
  margin = 4,
}) {
  if (typeof priceToY !== 'function' || !Number.isFinite(Number(height))) return [];
  const heightNum = Number(height);
  const inside = (y) =>
    y !== null && y !== undefined && Number.isFinite(Number(y)) && Number(y) >= margin && Number(y) <= heightNum - margin;
  const entries = [];

  const add = (kind, group, label, price, complete) => {
    if (price === null || price === undefined || !Number.isFinite(Number(price))) return;
    const y = priceToY(Number(price));
    if (!inside(y)) return;
    const suffix = complete === false ? '*' : '';
    entries.push({
      kind,
      group,
      price: Number(price),
      y: Number(y),
      text: `${label} ${formatPriceValue(price, precision)}${suffix}`,
    });
  };

  if (eth && typeof eth === 'object') {
    add('eth-high', 'eth', 'ETH HIGH', eth.high, eth.complete);
    add('eth-low', 'eth', 'ETH LOW', eth.low, eth.complete);
    add('eth-mid', 'eth', 'ETH MID', eth.mid, eth.complete);
    add('onvpoc', 'eth', 'ONVPOC', eth.poc, eth.complete);
  }
  if (fullVwap && typeof fullVwap === 'object') {
    add('full-vwap', 'full', 'FULL VWAP', fullVwap.value, fullVwap.complete);
  }
  if (rth && typeof rth === 'object') {
    add('rth-open', 'rth', 'RTH OPEN', rth.open, rth.complete);
    add('rth-high', 'rth', 'RTH HIGH', rth.high, rth.complete);
    add('rth-low', 'rth', 'RTH LOW', rth.low, rth.complete);
    add('rth-mid', 'rth', 'RTH MID', rth.mid, rth.complete);
    add('rth-vwap', 'rth', 'RTH VWAP', rth.vwap, rth.complete);
    add('ibh', 'ib', 'IBH', rth.ibh, rth.complete);
    add('ibl', 'ib', 'IBL', rth.ibl, rth.complete);
    const range = Number(rth.ibRange);
    if (rth.ibRange !== null && rth.ibRange !== undefined && Number.isFinite(range) && range > 0) {
      add('ib-2x-high', 'ib', '2xIBH', rth.ibHigh2x, rth.complete);
      add('ib-2x-low', 'ib', '2xIBL', rth.ibLow2x, rth.complete);
    }
  }
  return layoutLabelEntries(entries, heightNum, minGap, margin);
}

/**
 * Group consecutive chart bars into ETH/RTH/Closed session bands.
 * Returned indices reference the ascending bar-time array provided.
 */
export function sessionBandsFromTimes(barTimes) {
  if (!Array.isArray(barTimes) || barTimes.length === 0) return [];
  const times = barTimes
    .map((time) => Number(time))
    .filter((time) => Number.isFinite(time) && time > 0)
    .sort((a, b) => a - b);
  const bands = [];
  for (let i = 0; i < times.length; i += 1) {
    const session = sessionForEpoch(times[i]);
    if (session.key !== 'eth' && session.key !== 'rth' && session.key !== 'closed') continue;
    const last = bands[bands.length - 1];
    if (last && last.kind === session.key) {
      last.endIndex = i;
      last.lastTime = times[i];
    } else {
      bands.push({
        kind: session.key,
        startIndex: i,
        endIndex: i,
        firstTime: times[i],
        lastTime: times[i],
      });
    }
  }
  return bands;
}

/**
 * Align a minute-resolution RTH VWAP curve to chart bars, clipped to one RTH
 * session. Each bar samples the latest VWAP point inside that bar (by bar end),
 * carrying the cumulative value forward across quiet bars.
 */
export function buildVwapSeries({
  points,
  barTimes,
  barPeriodSec = 60,
  sessionStartMs,
  sessionEndMs,
}) {
  if (!Array.isArray(points) || points.length === 0) return [];
  if (!Array.isArray(barTimes) || barTimes.length === 0) return [];
  const period =
    Number.isFinite(Number(barPeriodSec)) && Number(barPeriodSec) > 0 ? Math.floor(Number(barPeriodSec)) : 60;
  const cleanPoints = points
    .map((point) => ({ time: Number(point && point.time), value: Number(point && point.value) }))
    .filter((point) => Number.isFinite(point.time) && Number.isFinite(point.value))
    .sort((a, b) => a.time - b.time);
  if (cleanPoints.length === 0) return [];
  const times = barTimes
    .map((time) => Number(time))
    .filter((time) => Number.isFinite(time))
    .sort((a, b) => a - b);
  if (times.length === 0) return [];

  const startSec = Number.isFinite(Number(sessionStartMs))
    ? Math.floor(Number(sessionStartMs) / 1000)
    : null;
  const endSec = Number.isFinite(Number(sessionEndMs))
    ? Math.floor(Number(sessionEndMs) / 1000)
    : null;

  const data = [];
  let pointIndex = -1;
  for (const time of times) {
    if (startSec !== null && time < startSec) continue;
    if (endSec !== null && time >= endSec) continue;
    const sampleUntil = time + period - 1;
    while (pointIndex + 1 < cleanPoints.length && cleanPoints[pointIndex + 1].time <= sampleUntil) {
      pointIndex += 1;
    }
    if (pointIndex >= 0) data.push({ time, value: cleanPoints[pointIndex].value });
  }
  return data;
}

/**
 * Convert developing-VPOC step history into Lightweight Charts line data
 * aligned to chart bar timestamps. Each step starts a new horizontal plateau
 * (rendered as a step function); the value is carried forward until the next
 * VPOC change, multiple intra-bar changes collapse to the last value in that
 * bar, and the line is clipped to the RTH session's bars.
 */
export function buildVpocStepSeries({
  history,
  barTimes,
  barPeriodSec = 60,
  sessionStartMs,
  sessionEndMs,
}) {
  if (!Array.isArray(barTimes) || barTimes.length === 0) return [];
  const period =
    Number.isFinite(Number(barPeriodSec)) && Number(barPeriodSec) > 0 ? Number(barPeriodSec) : 60;
  const times = barTimes
    .map((time) => Number(time))
    .filter((time) => Number.isFinite(time))
    .sort((a, b) => a - b);
  if (times.length === 0) return [];

  const startSec = Number.isFinite(Number(sessionStartMs))
    ? Math.floor(Number(sessionStartMs) / 1000)
    : null;
  const endSec = Number.isFinite(Number(sessionEndMs))
    ? Math.floor(Number(sessionEndMs) / 1000)
    : null;

  const steps = [];
  if (Array.isArray(history)) {
    for (const step of history) {
      const timeMs = Number(step && step.timeMs);
      const price = Number(step && step.price);
      if (!Number.isFinite(timeMs) || !Number.isFinite(price)) continue;
      const stepSec = Math.floor(timeMs / 1000);
      if (startSec !== null && stepSec < startSec) continue;
      if (endSec !== null && stepSec >= endSec) continue;
      steps.push({ barTime: Math.floor(stepSec / period) * period, price });
    }
  }
  if (steps.length === 0) return [];
  steps.sort((a, b) => a.barTime - b.barTime);

  const data = [];
  let stepIndex = 0;
  let currentPrice = null;
  for (const time of times) {
    if (startSec !== null && time < startSec) continue;
    if (endSec !== null && time >= endSec) continue;
    while (stepIndex < steps.length && steps[stepIndex].barTime <= time) {
      currentPrice = steps[stepIndex].price;
      stepIndex += 1;
    }
    if (currentPrice !== null) data.push({ time, value: currentPrice });
  }
  return data;
}

/**
 * Place the short right-side extension of the current VPOC line. It starts at
 * the developing line's latest point and stops at the right price scale (the
 * built-in price line only draws the axis label), never across the full chart.
 */
export function planVpocExtension({
  y,
  xStart,
  width,
  scaleWidth,
  height,
  margin = 2,
}) {
  if (![y, xStart, width, height].every((value) => value !== null && value !== undefined && Number.isFinite(Number(value)))) {
    return null;
  }
  const yNum = Number(y);
  const xNum = Number(xStart);
  const heightNum = Number(height);
  const scale = Number.isFinite(Number(scaleWidth)) ? Number(scaleWidth) : 0;
  const plotRight = Number(width) - scale;
  if (yNum < margin || yNum > heightNum - margin) return null;
  if (xNum < 0 || xNum > plotRight) return null;
  const segmentWidth = plotRight - xNum;
  if (segmentWidth <= 0) return null;
  return { left: xNum, top: yNum, width: segmentWidth };
}

/**
 * Place a short horizontal marker immediately to the left of the right price
 * scale (e.g. the FULL VWAP dotted stub). The marker never spans the chart.
 */
export function planRightAxisStub({
  y,
  width,
  scaleWidth,
  height,
  length = 18,
  margin = 2,
}) {
  if (![y, width, height].every((value) => value !== null && value !== undefined && Number.isFinite(Number(value)))) {
    return null;
  }
  const yNum = Number(y);
  const widthNum = Number(width);
  const heightNum = Number(height);
  const scale = Number.isFinite(Number(scaleWidth)) ? Math.max(0, Number(scaleWidth)) : 0;
  const lengthNum = Number.isFinite(Number(length)) ? Math.max(0, Number(length)) : 0;
  const marginNum = Number.isFinite(Number(margin)) ? Math.max(0, Number(margin)) : 0;
  if (yNum < marginNum || yNum > heightNum - marginNum) return null;
  const plotRight = widthNum - scale;
  const available = plotRight - marginNum;
  if (available <= 0 || lengthNum <= 0) return null;
  const stubWidth = Math.min(lengthNum, available);
  return { left: plotRight - stubWidth, top: yNum, width: stubWidth };
}

export function describeValueArea(valueArea) {
  if (!valueArea || typeof valueArea !== 'object') return '';
  const parts = [];
  const kindLabel =
    valueArea.sessionKind === 'evening' ? 'Evening' : valueArea.sessionKind === 'rth' ? 'RTH' : 'RTH';
  if (valueArea.sessionDate) parts.push(`${kindLabel} ${valueArea.sessionDate}`);
  if (
    Number.isFinite(Number(valueArea.sessionStartMs)) &&
    Number.isFinite(Number(valueArea.sessionEndMs))
  ) {
    parts.push(
      `${formatCT(Number(valueArea.sessionStartMs) / 1000, false)}–${formatCT(Number(valueArea.sessionEndMs) / 1000, false)} CT`,
    );
  }
  const phaseLabel =
    valueArea.phase === 'between'
      ? 'between sessions'
      : valueArea.phase === 'accumulating'
        ? 'accumulating'
        : valueArea.phase === 'frozen'
          ? 'frozen'
          : 'waiting for trades';
  parts.push(phaseLabel);
  if (!valueArea.complete && valueArea.phase !== 'between' && valueArea.phase !== 'empty') {
    parts.push('partial session');
  }
  if (valueArea.source) parts.push(`source: ${valueArea.source}`);
  return parts.join(' · ');
}

export function describePreviousValueArea(valueArea) {
  if (!valueArea || typeof valueArea !== 'object') return '';
  const kindLabel = valueArea.sessionKind === 'evening' ? 'Prior evening' : 'Prior RTH';
  const parts = [];
  if (valueArea.sessionDate) parts.push(`${kindLabel} ${valueArea.sessionDate}`);
  else parts.push(kindLabel);
  if (
    Number.isFinite(Number(valueArea.sessionStartMs)) &&
    Number.isFinite(Number(valueArea.sessionEndMs))
  ) {
    parts.push(
      `${formatCT(Number(valueArea.sessionStartMs) / 1000, false)}–${formatCT(Number(valueArea.sessionEndMs) / 1000, false)} CT`,
    );
  }
  if (valueArea.complete === false) parts.push('partial session');
  if (valueArea.source) parts.push(`source: ${valueArea.source}`);
  return parts.join(' · ');
}

const STATUS_MAP = {
  live: { label: 'LIVE', className: 'status-ok', bannerKind: 'ok', banner: null },
  degraded: { label: 'DEGRADED', className: 'status-warn', bannerKind: 'warn', banner: 'Feed degraded' },
  backfilling: { label: 'LOADING', className: 'status-warn', bannerKind: 'warn', banner: 'Loading history…' },
  connecting: { label: 'CONNECTING', className: 'status-muted', bannerKind: 'muted', banner: 'Connecting to Rithmic…' },
  authenticating: { label: 'AUTHENTICATING', className: 'status-muted', bannerKind: 'muted', banner: 'Authenticating…' },
  reconnecting: { label: 'RECONNECTING', className: 'status-warn', bannerKind: 'warn', banner: 'Reconnecting to Rithmic…' },
  auth_failed: { label: 'AUTH FAILED', className: 'status-err', bannerKind: 'err', banner: 'Rithmic login failed' },
  displaced: { label: 'DISPLACED', className: 'status-err', bannerKind: 'err', banner: 'Session displaced by another Rithmic login' },
  stopped: { label: 'OFFLINE', className: 'status-err', bannerKind: 'err', banner: 'Feed stopped' },
  idle: { label: 'CONNECTING', className: 'status-muted', bannerKind: 'muted', banner: 'Connecting…' },
};

export function mapStatus({ wsConnected, status }) {
  if (!wsConnected) {
    return {
      label: 'DISCONNECTED',
      className: 'status-err',
      bannerKind: 'err',
      banner: 'Connection to local server lost — reconnecting…',
      detail: 'Browser WebSocket is disconnected',
    };
  }
  if (!status || typeof status.state !== 'string') {
    return {
      label: 'CONNECTING',
      className: 'status-muted',
      bannerKind: 'muted',
      banner: 'Connecting…',
      detail: '',
    };
  }
  const mapped = STATUS_MAP[status.state] || STATUS_MAP.idle;
  const errorMessage = status.error && typeof status.error.message === 'string' ? status.error.message : '';
  const detailParts = [];
  if (status.detail) detailParts.push(status.detail);
  if (errorMessage && !detailParts.some((part) => part.includes(errorMessage))) detailParts.push(errorMessage);
  const detail = detailParts.join(' · ');
  let banner = mapped.banner;
  if (mapped.bannerKind !== 'ok') {
    if (status.state === 'degraded' && detail) banner = `Degraded — ${detail}`;
    else if (errorMessage) banner = `${mapped.banner}: ${errorMessage}`;
    else if (detail && (status.state === 'connecting' || status.state === 'authenticating' || status.state === 'backfilling')) banner = detail;
  }
  return {
    label: mapped.label,
    className: mapped.className,
    bannerKind: mapped.bannerKind,
    banner,
    detail: detail || mapped.label,
  };
}
