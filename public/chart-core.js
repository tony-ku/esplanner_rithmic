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

function partsFor(formatter, epochSec) {
  const parts = formatter.formatToParts(new Date(epochSec * 1000));
  const get = (type) => {
    const found = parts.find((part) => part.type === type);
    return found ? found.value : '00';
  };
  const hh = get('hour') === '24' ? '00' : get('hour');
  return { hh, mm: get('minute'), ss: get('second') };
}

/** epochSec is Unix epoch seconds (UTC). Returns HH:MM or HH:MM:SS in America/Chicago. */
export function formatCT(epochSec, withSeconds = false) {
  if (!Number.isFinite(epochSec)) return '—';
  const parts = partsFor(withSeconds ? ctWithSeconds : ctWithoutSeconds, epochSec);
  return withSeconds ? `${parts.hh}:${parts.mm}:${parts.ss}` : `${parts.hh}:${parts.mm}`;
}

/** Visual session classification in CT (display-only, not an exchange calendar). */
export function sessionForEpoch(epochSec) {
  if (!Number.isFinite(epochSec)) return { key: 'unknown', label: '—' };
  const { hh, mm } = partsFor(ctWithoutSeconds, epochSec);
  const mins = parseInt(hh, 10) * 60 + parseInt(mm, 10);
  if (mins >= 8 * 60 + 30 && mins < 16 * 60) return { key: 'rth', label: 'RTH · Day Session' };
  if (mins >= 16 * 60 && mins < 17 * 60) return { key: 'closed', label: 'Closed · Globex Break' };
  return { key: 'on', label: 'ON · Evening / Overnight' };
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
