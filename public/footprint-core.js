// Pure Footprint calculations shared by the browser renderer and Node tests.

export function priceToTicks(price, tickSize) {
  const tick = Number(tickSize);
  if (!Number.isFinite(price) || !Number.isFinite(tick) || tick <= 0) return 0;
  return Math.round(Number(price) / tick);
}

export function ticksToPrice(ticks, tickSize) {
  const value = Number(ticks) * Number(tickSize);
  if (!Number.isFinite(value)) return 0;
  return Number(value.toPrecision(12));
}

function cellTotal(cell) {
  return (cell.bidVolume || 0) + (cell.askVolume || 0) + (cell.neutralVolume || 0);
}

/**
 * Group raw tick cells into display rows of `ticksPerRow` ticks. Row keys are
 * integer group indexes aligned to zero (floor(tick / group)).
 */
export function groupCells(cells, tickSize, ticksPerRow = 1) {
  const group = Math.max(1, Math.floor(Number(ticksPerRow) || 1));
  const map = new Map();
  for (const cell of Array.isArray(cells) ? cells : []) {
    if (!cell || !Number.isFinite(Number(cell.price)) || Number(cell.price) <= 0) continue;
    const tick = priceToTicks(cell.price, tickSize);
    const rowIndex = Math.floor(tick / group);
    let row = map.get(rowIndex);
    if (!row) {
      row = {
        rowIndex,
        bidVolume: 0,
        askVolume: 0,
        neutralVolume: 0,
        bidTrades: 0,
        askTrades: 0,
        neutralTrades: 0,
        trades: 0,
      };
      map.set(rowIndex, row);
    }
    row.bidVolume += Number(cell.bidVolume) || 0;
    row.askVolume += Number(cell.askVolume) || 0;
    row.neutralVolume += Number(cell.neutralVolume) || 0;
    row.bidTrades += Number(cell.bidTrades) || 0;
    row.askTrades += Number(cell.askTrades) || 0;
    row.neutralTrades += Number(cell.neutralTrades) || 0;
    row.trades += Number(cell.trades) || 0;
  }
  return map;
}

/** Build a full price ladder from bar low to bar high (descending rows). */
export function buildFootprintDisplayRows(bar, tickSize, ticksPerRow = 1) {
  const group = Math.max(1, Math.floor(Number(ticksPerRow) || 1));
  const cells = Array.isArray(bar?.cells) ? bar.cells : [];
  const grouped = groupCells(cells, tickSize, group);
  let minTick = priceToTicks(bar?.low, tickSize);
  let maxTick = priceToTicks(bar?.high, tickSize);
  for (const cell of cells) {
    const t = priceToTicks(cell.price, tickSize);
    if (t < minTick) minTick = t;
    if (t > maxTick) maxTick = t;
  }
  if (!Number.isFinite(minTick) || !Number.isFinite(maxTick) || maxTick < minTick) return [];
  const minRow = Math.floor(minTick / group);
  const maxRow = Math.floor(maxTick / group);
  const rows = [];
  for (let rowIndex = maxRow; rowIndex >= minRow; rowIndex -= 1) {
    const found = grouped.get(rowIndex);
    const priceLow = ticksToPrice(rowIndex * group, tickSize);
    const priceHigh = ticksToPrice((rowIndex + 1) * group - 1, tickSize);
    rows.push({
      rowIndex,
      price: priceLow,
      priceLow,
      priceHigh,
      bidVolume: found?.bidVolume ?? 0,
      askVolume: found?.askVolume ?? 0,
      neutralVolume: found?.neutralVolume ?? 0,
      totalVolume: found ? cellTotal(found) : 0,
      bidTrades: found?.bidTrades ?? 0,
      askTrades: found?.askTrades ?? 0,
      neutralTrades: found?.neutralTrades ?? 0,
      trades: found?.trades ?? 0,
      hasCell: Boolean(found),
    });
  }
  return rows;
}

/**
 * Compute VolumeScope-style diagonal imbalances over descending display rows.
 * Ask imbalance: ask at a row >= percent * bid one row below (weak side min).
 * Bid imbalance: bid at a row >= percent * ask one row above (weak side min).
 */
export function annotateImbalances(rows, { imbalancePercent = 175, weakSideMin = 25 } = {}) {
  const ratio = Math.max(0, Number(imbalancePercent) || 0) / 100;
  const weakMin = Math.max(0, Number(weakSideMin) || 0);
  const result = rows.map((row) => ({
    ...row,
    askImbalance: false,
    bidImbalance: false,
    weakBid: false,
    weakAsk: false,
  }));
  for (let i = 0; i < result.length; i += 1) {
    const row = result[i];
    const below = result[i + 1];
    const above = result[i - 1];
    if (below && row.askVolume > 0 && below.bidVolume >= weakMin && row.askVolume >= ratio * below.bidVolume) {
      row.askImbalance = true;
      below.weakBid = true;
    }
    if (above && row.bidVolume > 0 && above.askVolume >= weakMin && row.bidVolume >= ratio * above.askVolume) {
      row.bidImbalance = true;
      above.weakAsk = true;
    }
  }
  return result;
}

/** Bar statistics and volume POC (max total; ties nearest VWAP then lower price). */
export function computeFootprintStats(rows) {
  let volume = 0;
  let bidVolume = 0;
  let askVolume = 0;
  let neutralVolume = 0;
  let priceVolumeSum = 0;
  let maxVolume = 0;
  let pocRow = null;
  let pocDistance = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    const total = row.totalVolume ?? cellTotal(row);
    volume += total;
    bidVolume += row.bidVolume || 0;
    askVolume += row.askVolume || 0;
    neutralVolume += row.neutralVolume || 0;
    priceVolumeSum += row.price * total;
    if (total > maxVolume) maxVolume = total;
  }
  const vwap = volume > 0 ? priceVolumeSum / volume : null;
  if (volume > 0) {
    for (const row of rows) {
      const total = row.totalVolume ?? cellTotal(row);
      if (total !== maxVolume) continue;
      const distance = vwap === null ? 0 : Math.abs(row.price - vwap);
      if (
        pocRow === null ||
        distance < pocDistance - 1e-9 ||
        (Math.abs(distance - pocDistance) <= 1e-9 && row.price < pocRow.price)
      ) {
        pocRow = row;
        pocDistance = distance;
      }
    }
  }
  const delta = askVolume - bidVolume;
  return {
    volume,
    bidVolume,
    askVolume,
    neutralVolume,
    delta,
    deltaPct: volume > 0 ? (delta / volume) * 100 : 0,
    vwap,
    pocPrice: pocRow ? pocRow.price : null,
    pocRowIndex: pocRow ? pocRow.rowIndex : null,
    maxRowVolume: maxVolume,
  };
}

export function contrastGamma(contrast) {
  if (contrast === 'low') return 0.7;
  if (contrast === 'lower') return 0.55;
  if (contrast === 'lowest') return 0.4;
  return 1;
}

export function profileScale(value, maxValue, contrast = 'linear') {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(maxValue) || maxValue <= 0) return 0;
  const ratio = Math.min(1, value / maxValue);
  return Math.pow(ratio, contrastGamma(contrast));
}

export function formatGridNumber(value) {
  if (!Number.isFinite(Number(value))) return '0';
  return String(Math.round(Number(value)));
}

export function formatSignedGridNumber(value) {
  const n = Math.round(Number(value) || 0);
  return n > 0 ? `+${n}` : String(n);
}
