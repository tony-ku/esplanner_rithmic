// Pure TPO / Market Profile calculations shared by the browser renderer and Node tests.

const LETTER_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export const TPO_LETTER_MIN_ROW_HEIGHT = 15;
export const TPO_BLOCK_MIN_ROW_HEIGHT = 6;
export const TPO_MIN_ROW_HEIGHT = 4;

function clampNumber(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Compute the visible vertical window for a TPO chart. Readable letters/blocks
 * are never shrunk below a legible height to fit the whole price range; the
 * chart scrolls vertically instead.
 */
export function computeTpoViewport({
  minRow,
  maxRow,
  plotHeight,
  plotTop = 0,
  zoomPx = null,
  displayMode = 'letters',
  topRow = null,
  anchorRow = null,
}) {
  const rowCount = maxRow - minRow + 1;
  const safePlotHeight = Math.max(1, plotHeight);
  const autoMin = displayMode === 'blocks' ? TPO_BLOCK_MIN_ROW_HEIGHT : TPO_LETTER_MIN_ROW_HEIGHT;
  let pxPerRow;
  let overflow = false;
  let resolvedTop = maxRow;
  const hasManualZoom = zoomPx !== null && zoomPx !== undefined && Number.isFinite(Number(zoomPx));
  if (!hasManualZoom) {
    const fit = safePlotHeight / Math.max(1, rowCount);
    if (fit >= autoMin) {
      pxPerRow = Math.min(36, fit);
      overflow = false;
    } else {
      pxPerRow = autoMin;
      overflow = rowCount * pxPerRow > safePlotHeight + 0.5;
    }
  } else {
    pxPerRow = clampNumber(Number(zoomPx), TPO_MIN_ROW_HEIGHT, 90);
    overflow = rowCount * pxPerRow > safePlotHeight + 0.5;
  }
  if (overflow) {
    const visibleRows = Math.max(1, Math.floor(safePlotHeight / pxPerRow));
    if (topRow !== null && topRow !== undefined && Number.isFinite(Number(topRow))) {
      resolvedTop = Math.round(Number(topRow));
    } else {
      const anchor = anchorRow !== null && anchorRow !== undefined && Number.isFinite(Number(anchorRow))
        ? Number(anchorRow)
        : maxRow;
      resolvedTop = Math.round(anchor + Math.floor(visibleRows / 2));
    }
    const minTop = minRow + Math.min(visibleRows - 1, rowCount - 1);
    resolvedTop = clampNumber(resolvedTop, minTop, maxRow);
  } else {
    resolvedTop = maxRow;
  }
  const gridHeight = rowCount * pxPerRow;
  const gridTop = overflow ? plotTop : plotTop + Math.max(0, (safePlotHeight - gridHeight) / 2);
  const visibleMinRow = overflow
    ? Math.max(minRow, resolvedTop - Math.floor(safePlotHeight / pxPerRow) - 1)
    : minRow;
  return {
    pxPerRow,
    topRow: resolvedTop,
    gridTop,
    overflow,
    visibleMinRow,
    visibleRows: overflow ? Math.floor(safePlotHeight / pxPerRow) + 1 : rowCount,
  };
}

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

/** Base-52 letter sequence: A..Z, a..z, AA.. */
export function letterForBracket(index) {
  let n = Math.max(0, Math.floor(Number(index) || 0));
  let label = '';
  for (;;) {
    label = LETTER_ALPHABET[n % 52] + label;
    n = Math.floor(n / 52) - 1;
    if (n < 0) break;
  }
  return label;
}

function cellTotal(cell) {
  return (cell.bidVolume || 0) + (cell.askVolume || 0) + (cell.neutralVolume || 0);
}

function computePocRow(rows) {
  let maxCount = 0;
  for (const row of rows) if (row.tpoCount > maxCount) maxCount = row.tpoCount;
  if (maxCount <= 0) return null;
  const minPrice = rows[0]?.priceLow ?? 0;
  const maxPrice = rows[rows.length - 1]?.priceHigh ?? 0;
  const center = (minPrice + maxPrice) / 2;
  let best = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.tpoCount !== maxCount) continue;
    const distance = Math.abs((row.priceLow + row.priceHigh) / 2 - center);
    if (best === null || distance < bestDistance - 1e-9) {
      best = i;
      bestDistance = distance;
    }
  }
  return best;
}

function expandValueAreaMethodA(rows, pocIndex, target) {
  let low = pocIndex;
  let high = pocIndex;
  let included = rows[pocIndex].tpoCount;
  const maxIterations = rows.length * 2 + 4;
  for (let iteration = 0; included < target && iteration < maxIterations; iteration += 1) {
    const upAvailable = high < rows.length - 1;
    const downAvailable = low > 0;
    if (!upAvailable && !downAvailable) break;
    const up1 = upAvailable ? rows[high + 1].tpoCount : 0;
    const up2 = upAvailable && high + 2 < rows.length ? rows[high + 2].tpoCount : 0;
    const down1 = downAvailable ? rows[low - 1].tpoCount : 0;
    const down2 = downAvailable && low - 2 >= 0 ? rows[low - 2].tpoCount : 0;
    const upSum = upAvailable ? up1 + up2 : -1;
    const downSum = downAvailable ? down1 + down2 : -1;
    // Investor/RT Method A: add two prices on the side with more TPOs; ties go upper.
    const chooseUp = !downAvailable ? true : !upAvailable ? false : upSum >= downSum;
    if (chooseUp) {
      const nextHigh = Math.min(rows.length - 1, high + 2);
      for (let i = high + 1; i <= nextHigh; i += 1) included += rows[i].tpoCount;
      high = nextHigh;
    } else {
      const nextLow = Math.max(0, low - 2);
      for (let i = low - 1; i >= nextLow; i -= 1) included += rows[i].tpoCount;
      low = nextLow;
    }
  }
  return { low, high };
}

function expandValueAreaMethodB(rows, pocIndex, target) {
  let low = pocIndex;
  let high = pocIndex;
  let included = rows[pocIndex].tpoCount;
  let singleStep = false;
  const maxIterations = rows.length * 4 + 8;
  for (let iteration = 0; included < target && iteration < maxIterations; iteration += 1) {
    const upAvailable = high < rows.length - 1;
    const downAvailable = low > 0;
    if (!upAvailable && !downAvailable) break;
    if (!singleStep) {
      const upPair = [high + 1, high + 2].filter((i) => i < rows.length);
      const downPair = [low - 1, low - 2].filter((i) => i >= 0);
      const upCount = upPair.reduce((sum, i) => sum + rows[i].tpoCount, 0);
      const downCount = downPair.reduce((sum, i) => sum + rows[i].tpoCount, 0);
      let addUp = false;
      let addDown = false;
      if (!upAvailable) addDown = true;
      else if (!downAvailable) addUp = true;
      else if (upCount > downCount) addUp = true;
      else if (downCount > upCount) addDown = true;
      else {
        addUp = true;
        addDown = true;
      }
      const chosenCount = (addUp ? upCount : 0) + (addDown ? downCount : 0);
      if (included + chosenCount > target) {
        singleStep = true;
        continue;
      }
      if (addUp) {
        for (const i of upPair) included += rows[i].tpoCount;
        high = upPair[upPair.length - 1];
      }
      if (addDown) {
        for (const i of downPair) included += rows[i].tpoCount;
        low = downPair[downPair.length - 1];
      }
    } else {
      const upRow = upAvailable ? rows[high + 1] : null;
      const downRow = downAvailable ? rows[low - 1] : null;
      if (upRow && downRow) {
        if (upRow.tpoCount > downRow.tpoCount) {
          included += upRow.tpoCount;
          high += 1;
        } else if (downRow.tpoCount > upRow.tpoCount) {
          included += downRow.tpoCount;
          low -= 1;
        } else {
          included += upRow.tpoCount + downRow.tpoCount;
          high += 1;
          low -= 1;
        }
      } else if (upRow) {
        included += upRow.tpoCount;
        high += 1;
      } else if (downRow) {
        included += downRow.tpoCount;
        low -= 1;
      }
    }
  }
  return { low, high };
}

export function computeTpoValueArea(rows, percent = 70, method = 'A') {
  const pocIndex = computePocRow(rows);
  if (pocIndex === null) {
    return { pocRowIndex: null, pocPrice: null, valRowIndex: null, vahRowIndex: null, val: null, vah: null, totalTpo: 0 };
  }
  const totalTpo = rows.reduce((sum, row) => sum + row.tpoCount, 0);
  const pct = Math.max(0, Math.min(100, Number(percent) || 70));
  const target = totalTpo * (pct / 100);
  const expanded = method === 'B' ? expandValueAreaMethodB(rows, pocIndex, target) : expandValueAreaMethodA(rows, pocIndex, target);
  return {
    pocRowIndex: pocIndex,
    pocPrice: rows[pocIndex].price,
    valRowIndex: expanded.low,
    vahRowIndex: expanded.high,
    val: rows[expanded.low].price,
    vah: rows[expanded.high].price,
    totalTpo,
  };
}

export function computeVolumeProfileRows(rows, percent = 70) {
  const result = { volumePocRowIndex: null, volumePoc: null, volumeValRowIndex: null, volumeVahRowIndex: null, volumeVal: null, volumeVah: null };
  if (!rows.length) return result;
  let totalVolume = 0;
  let priceVolumeSum = 0;
  let maxVolume = 0;
  for (const row of rows) {
    totalVolume += row.volume;
    priceVolumeSum += row.price * row.volume;
    if (row.volume > maxVolume) maxVolume = row.volume;
  }
  if (totalVolume <= 0 || maxVolume <= 0) return result;
  const vwap = priceVolumeSum / totalVolume;
  let poc = null;
  let pocDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.volume !== maxVolume) continue;
    const distance = Math.abs(row.price - vwap);
    if (poc === null || distance < pocDistance - 1e-9 || (Math.abs(distance - pocDistance) <= 1e-9 && row.price < rows[poc].price)) {
      poc = i;
      pocDistance = distance;
    }
  }
  if (poc === null) return result;
  let low = poc;
  let high = poc;
  let included = rows[poc].volume;
  const target = totalVolume * (Math.max(0, Math.min(100, Number(percent) || 70)) / 100);
  const volumeAt = (i) => (i >= 0 && i < rows.length ? rows[i].volume : 0);
  for (let iteration = 0; included < target && iteration < rows.length * 2 + 4; iteration += 1) {
    const upAvailable = high < rows.length - 1;
    const downAvailable = low > 0;
    if (!upAvailable && !downAvailable) break;
    const up1 = upAvailable ? volumeAt(high + 1) : 0;
    const up2 = upAvailable ? volumeAt(high + 2) : 0;
    const down1 = downAvailable ? volumeAt(low - 1) : 0;
    const down2 = downAvailable ? volumeAt(low - 2) : 0;
    const upSum = upAvailable ? up1 + up2 : -1;
    const downSum = downAvailable ? down1 + down2 : -1;
    if (upSum <= 0 && downSum <= 0) {
      if (upAvailable) high = Math.min(rows.length - 1, high + 2);
      if (downAvailable) low = Math.max(0, low - 2);
      continue;
    }
    let chooseUp;
    if (!downAvailable) chooseUp = true;
    else if (!upAvailable) chooseUp = false;
    else if (upSum !== downSum) chooseUp = upSum > downSum;
    else if (up1 !== down1) chooseUp = up1 > down1;
    else chooseUp = true;
    if (chooseUp) {
      const next = Math.min(rows.length - 1, high + 2);
      for (let i = high + 1; i <= next; i += 1) included += rows[i].volume;
      high = next;
    } else {
      const next = Math.max(0, low - 2);
      for (let i = low - 1; i >= next; i -= 1) included += rows[i].volume;
      low = next;
    }
  }
  return {
    volumePocRowIndex: poc,
    volumePoc: rows[poc].price,
    volumeValRowIndex: low,
    volumeVahRowIndex: high,
    volumeVal: rows[low].price,
    volumeVah: rows[high].price,
  };
}

function rangeForMinutes(minutes, startMs, durationMinutes) {
  const endMs = startMs + Math.max(1, durationMinutes) * 60_000;
  let high = null;
  let low = null;
  for (const minute of minutes) {
    const t = minute.time * 1000;
    if (t < startMs || t >= endMs) continue;
    if (Number.isFinite(minute.high)) high = high === null ? minute.high : Math.max(high, minute.high);
    if (Number.isFinite(minute.low)) low = low === null ? minute.low : Math.min(low, minute.low);
  }
  return high !== null && low !== null ? { high, low } : null;
}

export function buildTpoSessionProfile(session, instrument, settings) {
  const tickSize = Number(instrument?.tickSize) > 0 ? Number(instrument.tickSize) : 0.25;
  const precision = Number.isInteger(instrument?.pricePrecision) ? instrument.pricePrecision : 2;
  const letterTicks = Math.max(1, Math.floor(Number(settings.letterTicks) || 1));
  const bracketMinutes = Math.max(1, Math.floor(Number(settings.bracketMinutes) || 30));
  const bracketMs = bracketMinutes * 60_000;
  const startMs = Number(session.sessionStartMs);
  const endMs = Number(session.sessionEndMs);
  const minutes = [...(session.minutes || [])].sort((a, b) => a.time - b.time);

  const brackets = new Map();
  const rowMap = new Map();
  let maxBracketIndex = -1;
  for (const minute of minutes) {
    const minuteMs = minute.time * 1000;
    const rawIndex = Math.floor((minuteMs - startMs) / bracketMs);
    const bracketIndex = Math.max(0, rawIndex);
    if (bracketIndex > maxBracketIndex) maxBracketIndex = bracketIndex;
    let bracket = brackets.get(bracketIndex);
    if (!bracket) {
      bracket = {
        index: bracketIndex,
        letter: letterForBracket(bracketIndex),
        startMs: startMs + bracketIndex * bracketMs,
        endMs: startMs + (bracketIndex + 1) * bracketMs,
        open: minute.open,
        high: minute.high,
        low: minute.low,
        close: minute.close,
        volume: 0,
        trades: 0,
        delta: 0,
      };
      brackets.set(bracketIndex, bracket);
    }
    bracket.high = Math.max(bracket.high, minute.high);
    bracket.low = Math.min(bracket.low, minute.low);
    bracket.close = minute.close;
    bracket.volume += Number(minute.volume) || 0;
    bracket.trades += Number(minute.trades) || 0;

    const seenRows = new Set();
    for (const cell of Array.isArray(minute.levels) ? minute.levels : []) {
      if (!cell || !Number.isFinite(Number(cell.price)) || Number(cell.price) <= 0) continue;
      const total = cellTotal(cell);
      if (total <= 0) continue;
      const tick = priceToTicks(cell.price, tickSize);
      const rowIndex = Math.floor(tick / letterTicks);
      seenRows.add(rowIndex);
      let row = rowMap.get(rowIndex);
      if (!row) {
        const priceLow = ticksToPrice(rowIndex * letterTicks, tickSize);
        const priceHigh = ticksToPrice((rowIndex + 1) * letterTicks - 1, tickSize);
        row = {
          rowIndex,
          price: priceLow,
          priceLow,
          priceHigh,
          letters: new Set(),
          volume: 0,
          bidVolume: 0,
          askVolume: 0,
          neutralVolume: 0,
          trades: 0,
        };
        rowMap.set(rowIndex, row);
      }
      row.letters.add(bracketIndex);
      row.volume += total;
      row.bidVolume += Number(cell.bidVolume) || 0;
      row.askVolume += Number(cell.askVolume) || 0;
      row.neutralVolume += Number(cell.neutralVolume) || 0;
      row.trades += Number(cell.trades) || 0;
      bracket.delta += (Number(cell.askVolume) || 0) - (Number(cell.bidVolume) || 0);
    }
    // Ensure a touched row is counted once per bracket even when several ticks
    // inside one aggregated price row traded during the bracket.
    for (const rowIndex of seenRows) {
      const row = rowMap.get(rowIndex);
      if (row) row.letters.add(bracketIndex);
    }
  }

  const bracketList = [...brackets.keys()].sort((a, b) => a - b).map((i) => brackets.get(i));
  const bracketIndexes = [...brackets.keys()].sort((a, b) => a - b);
  const rows = [];
  if (rowMap.size > 0) {
    const rowIndexes = [...rowMap.keys()].sort((a, b) => a - b);
    const minRow = rowIndexes[0];
    const maxRow = rowIndexes[rowIndexes.length - 1];
    for (let rowIndex = minRow; rowIndex <= maxRow; rowIndex += 1) {
      const found = rowMap.get(rowIndex);
      const priceLow = ticksToPrice(rowIndex * letterTicks, tickSize);
      const priceHigh = ticksToPrice((rowIndex + 1) * letterTicks - 1, tickSize);
      const letters = found ? [...found.letters].sort((a, b) => a - b) : [];
      rows.push({
        rowIndex,
        price: priceLow,
        priceLow,
        priceHigh,
        letters,
        letterLabels: letters.map((i) => letterForBracket(i)),
        tpoCount: letters.length,
        volume: found?.volume ?? 0,
        bidVolume: found?.bidVolume ?? 0,
        askVolume: found?.askVolume ?? 0,
        neutralVolume: found?.neutralVolume ?? 0,
        delta: (found?.askVolume ?? 0) - (found?.bidVolume ?? 0),
        trades: found?.trades ?? 0,
      });
    }
  }

  const va = computeTpoValueArea(rows, settings.valueAreaPercent, settings.valueAreaMethod);
  const volumeStats = computeVolumeProfileRows(rows, settings.valueAreaPercent);
  const toRowIndex = (arrayIndex) =>
    arrayIndex === null || arrayIndex === undefined ? null : rows[arrayIndex]?.rowIndex ?? null;
  const vaRowIndexes = {
    pocRowIndex: toRowIndex(va.pocRowIndex),
    valRowIndex: toRowIndex(va.valRowIndex),
    vahRowIndex: toRowIndex(va.vahRowIndex),
  };
  const volumeRowIndexes = {
    volumePocRowIndex: toRowIndex(volumeStats.volumePocRowIndex),
    volumeValRowIndex: toRowIndex(volumeStats.volumeValRowIndex),
    volumeVahRowIndex: toRowIndex(volumeStats.volumeVahRowIndex),
  };
  const singles = new Set();
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].tpoCount !== 1) continue;
    let above = false;
    let below = false;
    for (let j = i + 1; j < rows.length; j += 1) if (rows[j].tpoCount >= 2) above = true;
    for (let j = i - 1; j >= 0; j -= 1) if (rows[j].tpoCount >= 2) below = true;
    if (above && below) singles.add(rows[i].rowIndex);
  }

  let high = null;
  let low = null;
  let volume = 0;
  let delta = 0;
  let trades = 0;
  let bidVolume = 0;
  let askVolume = 0;
  let tpoCount = 0;
  for (const row of rows) {
    volume += row.volume;
    delta += row.delta;
    trades += row.trades;
    bidVolume += row.bidVolume;
    askVolume += row.askVolume;
    tpoCount += row.tpoCount;
  }
  for (const minute of minutes) {
    if (Number.isFinite(minute.high) && (high === null || minute.high > high)) high = minute.high;
    if (Number.isFinite(minute.low) && (low === null || minute.low < low)) low = minute.low;
  }
  if (high === null || low === null) {
    high = rows.length ? Math.max(...rows.map((row) => row.priceHigh)) : null;
    low = rows.length ? Math.min(...rows.map((row) => row.priceLow)) : null;
  }

  const ib = rangeForMinutes(minutes, startMs, Number(settings.ibMinutes) || 60);
  const or = rangeForMinutes(minutes, startMs, Number(settings.orMinutes) || 1);
  const closingPrice = minutes.length ? minutes[minutes.length - 1].close : null;

  return {
    sessionKey: session.sessionKey,
    sessionKind: session.sessionKind,
    sessionDate: session.sessionDate,
    sessionStartMs: startMs,
    sessionEndMs: endMs,
    brackets: bracketList,
    bracketIndexes,
    bracketCount: maxBracketIndex >= 0 ? maxBracketIndex + 1 : 0,
    rows,
    letterTicks,
    bracketMinutes,
    high,
    low,
    open: minutes.length ? minutes[0].open : null,
    close: closingPrice,
    volume,
    delta,
    trades,
    bidVolume,
    askVolume,
    tpoCount,
    ...va,
    ...vaRowIndexes,
    ...volumeStats,
    ...volumeRowIndexes,
    singlesRowIndices: singles,
    ib,
    or,
  };
}

export function buildTpoProfiles(minutes, instrument, settings) {
  const bySession = new Map();
  for (const minute of Array.isArray(minutes) ? minutes : []) {
    if (!minute || !minute.sessionKey) continue;
    if (!Number.isFinite(Number(minute.time))) continue;
    let session = bySession.get(minute.sessionKey);
    if (!session) {
      session = {
        sessionKey: minute.sessionKey,
        sessionKind: minute.sessionKind,
        sessionDate: minute.sessionDate,
        sessionStartMs: Number(minute.sessionStartMs),
        sessionEndMs: Number(minute.sessionEndMs),
        minutes: [],
      };
      bySession.set(minute.sessionKey, session);
    }
    session.minutes.push(minute);
  }
  let sessions = [...bySession.values()].sort((a, b) => a.sessionStartMs - b.sessionStartMs);
  const scope = settings?.sessions ?? 'all';
  if (scope === 'rth' || scope === 'evening') {
    sessions = sessions.filter((session) => session.sessionKind === scope);
  }
  const maxSessions = Math.max(1, Number(settings?.maxSessions) || 6);
  if (sessions.length > maxSessions) sessions = sessions.slice(sessions.length - maxSessions);
  return sessions
    .filter((session) => Array.isArray(session.minutes) && session.minutes.length > 0)
    .map((session) => buildTpoSessionProfile(session, instrument, settings));
}
