// Pure MBO analytics helpers shared by the ladder UI, footprint overlay and Node tests.

const DEFAULT_ACTIVITY_WINDOW_MS = 5000;
const DEFAULT_FLASH_MS = 2500;
const DEFAULT_ABSORPTION_MIN_VOLUME = 10;
const MAX_ACTIVITY_BUCKETS_RETAINED = 172800; // 48 hours of 1-second buckets

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizePrice(price) {
  const n = Number(price);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Number(n.toPrecision(12));
}

function emptyAggregateCell(price = 0) {
  return {
    price,
    bidAddedSize: 0,
    bidRemovedSize: 0,
    bidConsumedSize: 0,
    bidPulledSize: 0,
    bidRefillCount: 0,
    askAddedSize: 0,
    askRemovedSize: 0,
    askConsumedSize: 0,
    askPulledSize: 0,
    askRefillCount: 0,
    buyVolume: 0,
    sellVolume: 0,
    unknownVolume: 0,
    trades: 0,
    lastAtMs: 0,
  };
}

function normalizeCell(raw, price) {
  const cell = emptyAggregateCell(price);
  if (!raw || typeof raw !== 'object') return cell;
  cell.bidAddedSize = Math.max(0, num(raw.bidAddedSize));
  cell.bidRemovedSize = Math.max(0, num(raw.bidRemovedSize));
  cell.bidConsumedSize = Math.max(0, num(raw.bidConsumedSize));
  cell.bidPulledSize = Math.max(0, num(raw.bidPulledSize));
  cell.bidRefillCount = Math.max(0, num(raw.bidRefillCount));
  cell.askAddedSize = Math.max(0, num(raw.askAddedSize));
  cell.askRemovedSize = Math.max(0, num(raw.askRemovedSize));
  cell.askConsumedSize = Math.max(0, num(raw.askConsumedSize));
  cell.askPulledSize = Math.max(0, num(raw.askPulledSize));
  cell.askRefillCount = Math.max(0, num(raw.askRefillCount));
  cell.buyVolume = Math.max(0, num(raw.buyVolume));
  cell.sellVolume = Math.max(0, num(raw.sellVolume));
  cell.unknownVolume = Math.max(0, num(raw.unknownVolume));
  cell.trades = Math.max(0, num(raw.trades));
  cell.lastAtMs = num(raw.lastAtMs);
  return cell;
}

function addCellInto(target, source) {
  target.bidAddedSize += source.bidAddedSize;
  target.bidRemovedSize += source.bidRemovedSize;
  target.bidConsumedSize += source.bidConsumedSize;
  target.bidPulledSize += source.bidPulledSize;
  target.bidRefillCount += source.bidRefillCount;
  target.askAddedSize += source.askAddedSize;
  target.askRemovedSize += source.askRemovedSize;
  target.askConsumedSize += source.askConsumedSize;
  target.askPulledSize += source.askPulledSize;
  target.askRefillCount += source.askRefillCount;
  target.buyVolume += source.buyVolume;
  target.sellVolume += source.sellVolume;
  target.unknownVolume += source.unknownVolume;
  target.trades += source.trades;
  if (source.lastAtMs > target.lastAtMs) target.lastAtMs = source.lastAtMs;
}

/**
 * Merge live activity buckets into a Map<timeSec, bucket>. Replaces any bucket
 * with the same timestamp because the server sends cumulative bucket state.
 */
export function mergeMboActivityBuckets(targetMap, buckets, retainSeconds = MAX_ACTIVITY_BUCKETS_RETAINED) {
  const target = targetMap instanceof Map ? targetMap : new Map();
  for (const bucket of Array.isArray(buckets) ? buckets : []) {
    if (!bucket || !Number.isFinite(Number(bucket.time))) continue;
    if (!Array.isArray(bucket.levels) || bucket.levels.length === 0) continue;
    const time = Math.floor(Number(bucket.time));
    target.set(time, {
      time,
      levels: bucket.levels
        .map((cell) => {
          const price = normalizePrice(cell?.price);
          if (price === null) return null;
          return normalizeCell(cell, price);
        })
        .filter(Boolean),
    });
  }
  if (Number.isFinite(retainSeconds) && retainSeconds > 0 && target.size > 0) {
    const newest = Math.max(...target.keys());
    const cutoff = newest - retainSeconds;
    for (const time of target.keys()) {
      if (time < cutoff) target.delete(time);
    }
  }
  return target;
}

/** Build a time-sorted index over MBO activity buckets for fast bar-range lookup. */
export function buildMboActivityIndex(buckets) {
  const input = buckets instanceof Map ? [...buckets.values()] : buckets;
  const byTime = new Map();
  for (const bucket of Array.isArray(input) ? input : []) {
    if (!bucket || !Number.isFinite(Number(bucket.time))) continue;
    const time = Math.floor(Number(bucket.time));
    let prices = byTime.get(time);
    if (!prices) {
      prices = new Map();
      byTime.set(time, prices);
    }
    for (const raw of Array.isArray(bucket.levels) ? bucket.levels : []) {
      const price = normalizePrice(raw?.price);
      if (price === null) continue;
      const cell = normalizeCell(raw, price);
      const existing = prices.get(price);
      if (existing) addCellInto(existing, cell);
      else prices.set(price, cell);
    }
  }
  const times = [...byTime.keys()].sort((a, b) => a - b);
  return { byTime, times };
}

function lowerBound(times, value) {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function signalToneAbsorption(side) {
  return side === 'bid' ? 'Bid absorption' : 'Ask absorption';
}

/**
 * Annotate descending footprint display rows with MBO order-flow metrics and
 * heuristic absorption/exhaustion signals for the bar's time range. Pulled
 * size remains part of the underlying metrics (and is used to avoid flagging
 * absorption/exhaustion), but is not surfaced as a footprint marker because
 * ordinary cancels are too frequent to be a useful visual signal.
 *
 * Heuristics (all thresholds use live MBO trade volume/order events):
 * - Bid absorption: aggressive sells consumed bid orders while bids refilled.
 * - Ask absorption: aggressive buys consumed ask orders while offers refilled.
 * - Seller exhaustion: sell-heavy low row, bid liquidity consumed/pulled without
 *   refill and the bar closes away from its low.
 * - Buyer exhaustion: buy-heavy high row, ask liquidity consumed/pulled without
 *   refill and the bar closes away from its high.
 */
export function annotateFootprintMbo(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const { bar, tickSize, ticksPerRow = 1 } = options;
  const rawIndex = options.index ?? options.activityIndex ?? null;
  const minVolume = Math.max(1, num(options.minVolume) || DEFAULT_ABSORPTION_MIN_VOLUME);
  if (list.length === 0) return [];
  if (
    !bar ||
    !rawIndex ||
    !Number.isFinite(Number(tickSize)) ||
    Number(tickSize) <= 0 ||
    !Number.isFinite(Number(bar.startTimeMs)) ||
    !Number.isFinite(Number(bar.endTimeMs))
  ) {
    return list.map((row) => ({ ...row, mbo: null }));
  }
  const index = rawIndex.byTime instanceof Map && Array.isArray(rawIndex.times)
    ? rawIndex
    : buildMboActivityIndex(rawIndex);
  if (index.times.length === 0) return list.map((row) => ({ ...row, mbo: null }));

  const fromSec = Math.floor(Number(bar.startTimeMs) / 1000);
  const toSec = Math.floor(Number(bar.endTimeMs) / 1000);
  const group = Math.max(1, Math.floor(num(ticksPerRow) || 1));
  const tick = Number(tickSize);
  const aggByRow = new Map();
  const startIdx = lowerBound(index.times, fromSec);
  for (let i = startIdx; i < index.times.length; i += 1) {
    const time = index.times[i];
    if (time > toSec) break;
    const prices = index.byTime.get(time);
    if (!prices) continue;
    for (const cell of prices.values()) {
      const priceTick = Math.round(cell.price / tick);
      const rowIndex = Math.floor(priceTick / group);
      let agg = aggByRow.get(rowIndex);
      if (!agg) {
        agg = emptyAggregateCell();
        aggByRow.set(rowIndex, agg);
      }
      addCellInto(agg, cell);
    }
  }
  if (aggByRow.size === 0) return list.map((row) => ({ ...row, mbo: null }));

  let minRowIndex = Number.POSITIVE_INFINITY;
  let maxRowIndex = Number.NEGATIVE_INFINITY;
  for (const row of list) {
    const ri = Number(row?.rowIndex);
    if (!Number.isFinite(ri)) continue;
    if (ri < minRowIndex) minRowIndex = ri;
    if (ri > maxRowIndex) maxRowIndex = ri;
  }
  const barLow = num(bar.low);
  const barHigh = num(bar.high);
  const barClose = num(bar.close);
  const barRange = Math.max(barHigh - barLow, tick);
  const lowRejected = barClose > barLow + tick * 0.5;
  const highRejected = barClose < barHigh - tick * 0.5;

  return list.map((row) => {
    const agg = aggByRow.get(Number(row?.rowIndex));
    if (!agg) return { ...row, mbo: null };
    const hasOrderActivity =
      agg.bidAddedSize +
        agg.bidRemovedSize +
        agg.bidConsumedSize +
        agg.bidPulledSize +
        agg.bidRefillCount +
        agg.askAddedSize +
        agg.askRemovedSize +
        agg.askConsumedSize +
        agg.askPulledSize +
        agg.askRefillCount >
      0;
    // Only annotate when there is actual order-flow activity; trade-only
    // buckets carry no order-book evidence for absorption/exhaustion.
    if (!hasOrderActivity) return { ...row, mbo: null };

    const bidAdded = agg.bidAddedSize;
    const bidConsumed = agg.bidConsumedSize;
    const bidPulled = agg.bidPulledSize;
    const bidRefill = agg.bidRefillCount;
    const askAdded = agg.askAddedSize;
    const askConsumed = agg.askConsumedSize;
    const askPulled = agg.askPulledSize;
    const askRefill = agg.askRefillCount;
    const buyVol = agg.buyVolume;
    const sellVol = agg.sellVolume;

    const bidReplenished = bidRefill > 0 || bidAdded >= bidConsumed * 0.5;
    const askReplenished = askRefill > 0 || askAdded >= askConsumed * 0.5;
    const bidConsumedShare = bidConsumed / Math.max(1, bidConsumed + bidPulled);
    const askConsumedShare = askConsumed / Math.max(1, askConsumed + askPulled);
    const bidAbsorbPressure = clamp01(sellVol / Math.max(1, minVolume * 3));
    const askAbsorbPressure = clamp01(buyVol / Math.max(1, minVolume * 3));
    const bidAbsorption =
      hasOrderActivity &&
      sellVol >= minVolume &&
      sellVol >= buyVol * 0.75 &&
      bidConsumed > 0 &&
      bidReplenished &&
      bidPulled <= bidConsumed * 1.5 + 1;
    const askAbsorption =
      hasOrderActivity &&
      buyVol >= minVolume &&
      buyVol >= sellVol * 0.75 &&
      askConsumed > 0 &&
      askReplenished &&
      askPulled <= askConsumed * 1.5 + 1;
    const bidAbsorptionScore = bidAbsorption
      ? clamp01(0.35 * bidAbsorbPressure + 0.35 * bidConsumedShare + 0.3 * (bidRefill > 0 ? 1 : 0.6))
      : 0;
    const askAbsorptionScore = askAbsorption
      ? clamp01(0.35 * askAbsorbPressure + 0.35 * askConsumedShare + 0.3 * (askRefill > 0 ? 1 : 0.6))
      : 0;

    const removedBid = bidConsumed + bidPulled;
    const removedAsk = askConsumed + askPulled;
    const atLow = Number.isFinite(minRowIndex) && Number(row.rowIndex) <= minRowIndex + 1;
    const atHigh = Number.isFinite(maxRowIndex) && Number(row.rowIndex) >= maxRowIndex - 1;
    const sellerExhaustion =
      hasOrderActivity &&
      atLow &&
      lowRejected &&
      sellVol >= minVolume &&
      sellVol >= buyVol * 0.9 &&
      bidConsumed > 0 &&
      removedBid >= Math.max(1, sellVol * 0.1) &&
      !bidReplenished;
    const buyerExhaustion =
      hasOrderActivity &&
      atHigh &&
      highRejected &&
      buyVol >= minVolume &&
      buyVol >= sellVol * 0.9 &&
      askConsumed > 0 &&
      removedAsk >= Math.max(1, buyVol * 0.1) &&
      !askReplenished;
    const rejectionLow = clamp01((barClose - barLow) / barRange);
    const rejectionHigh = clamp01((barHigh - barClose) / barRange);
    const sellerExhaustionScore = sellerExhaustion
      ? clamp01(
          0.4 * clamp01(sellVol / Math.max(1, minVolume * 3)) +
            0.35 * clamp01(removedBid / Math.max(1, sellVol)) +
            0.25 * rejectionLow,
        )
      : 0;
    const buyerExhaustionScore = buyerExhaustion
      ? clamp01(
          0.4 * clamp01(buyVol / Math.max(1, minVolume * 3)) +
            0.35 * clamp01(removedAsk / Math.max(1, buyVol)) +
            0.25 * rejectionHigh,
        )
      : 0;

    const absorption =
      bidAbsorptionScore === 0 && askAbsorptionScore === 0
        ? null
        : bidAbsorptionScore >= askAbsorptionScore
          ? 'bid'
          : 'ask';
    const exhaustion =
      sellerExhaustionScore === 0 && buyerExhaustionScore === 0
        ? null
        : sellerExhaustionScore >= buyerExhaustionScore
          ? 'sell'
          : 'buy';

    return {
      ...row,
      mbo: {
        available: hasOrderActivity,
        buyVolume: buyVol,
        sellVolume: sellVol,
        unknownVolume: agg.unknownVolume,
        trades: agg.trades,
        bidAddedSize: bidAdded,
        bidRemovedSize: agg.bidRemovedSize,
        bidConsumedSize: bidConsumed,
        bidPulledSize: bidPulled,
        bidRefillCount: bidRefill,
        askAddedSize: askAdded,
        askRemovedSize: agg.askRemovedSize,
        askConsumedSize: askConsumed,
        askPulledSize: askPulled,
        askRefillCount: askRefill,
        bidAbsorption,
        askAbsorption,
        sellerExhaustion,
        buyerExhaustion,
        absorption,
        exhaustion,
        absorptionScore: Math.max(bidAbsorptionScore, askAbsorptionScore),
        exhaustionScore: Math.max(sellerExhaustionScore, buyerExhaustionScore),
      },
    };
  });
}

/** Human-readable hover text for a footprint row's MBO annotation. */
export function describeFootprintMbo(rowMbo) {
  if (!rowMbo) return '';
  const lines = [];
  const signals = [];
  if (rowMbo.bidAbsorption) signals.push(signalToneAbsorption('bid'));
  if (rowMbo.askAbsorption) signals.push(signalToneAbsorption('ask'));
  if (rowMbo.sellerExhaustion) signals.push('Seller exhaustion (rejected low)');
  if (rowMbo.buyerExhaustion) signals.push('Buyer exhaustion (rejected high)');
  if (signals.length > 0) lines.push(`MBO signals: ${signals.join(' · ')} (heuristic)`);
  if (!rowMbo.available) {
    lines.push(`MBO trade volume: buy ${Math.round(rowMbo.buyVolume)} / sell ${Math.round(rowMbo.sellVolume)} (no order events)`);
    return lines.join('\n');
  }
  lines.push(
    `MBO bid flow: consumed ${Math.round(rowMbo.bidConsumedSize)} · pulled ${Math.round(rowMbo.bidPulledSize)} · added ${Math.round(rowMbo.bidAddedSize)} · refills ${Math.round(rowMbo.bidRefillCount)}`,
  );
  lines.push(
    `MBO ask flow: consumed ${Math.round(rowMbo.askConsumedSize)} · pulled ${Math.round(rowMbo.askPulledSize)} · added ${Math.round(rowMbo.askAddedSize)} · refills ${Math.round(rowMbo.askRefillCount)}`,
  );
  return lines.join('\n');
}

/**
 * Summarize a ladder price level for rendering: largest order/wall weight and
 * recent event markers (absorption, fill/consume, pull, refill, add/change).
 */
export function describeMboLevelActivity(level, side, options = {}) {
  const orders = Array.isArray(level?.orders) ? level.orders : [];
  const largestOrders = Array.isArray(level?.largestOrders) ? level.largestOrders : [];
  let largestOrder = null;
  let knownSize = 0;
  const seen = new Set();
  for (const order of [...largestOrders, ...orders]) {
    if (!order) continue;
    const id = typeof order.orderId === 'string' ? order.orderId : null;
    if (id !== null) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const size = num(order.size);
    knownSize += size;
    if (!largestOrder || size > num(largestOrder.size)) largestOrder = order;
  }
  const totalSize = num(level?.size) > 0 ? num(level.size) : knownSize;
  const orderCount =
    Number.isFinite(Number(level?.orderCount)) && Number(level.orderCount) > 0
      ? Number(level.orderCount)
      : orders.length;
  const averageOrder = orderCount > 0 ? totalSize / orderCount : 0;
  const largestSize = largestOrder ? num(largestOrder.size) : 0;
  const wall =
    largestOrder &&
    orderCount > 0 &&
    largestSize >= 5 &&
    (orderCount === 1 || largestSize >= averageOrder * 1.5)
      ? largestOrder
      : null;
  const activity = level?.activity;
  if (!activity) {
    return {
      hasActivity: false,
      recent: false,
      eventType: null,
      tags: [],
      largestOrder,
      largestSize,
      wall,
      averageOrder: averageOrder,
      title: wall
        ? `Largest order ${largestOrder.orderId} · size ${largestSize} · priority ${largestOrder.priority}`
        : '',
    };
  }
  const nowMs = Number.isFinite(Number(options.nowMs))
    ? Number(options.nowMs)
    : Number.isFinite(Number(activity.lastEventAtMs))
      ? Number(activity.lastEventAtMs)
      : Date.now();
  const windowMs = Math.max(0, num(options.activityWindowMs ?? activity.windowMs ?? DEFAULT_ACTIVITY_WINDOW_MS));
  const flashMs = Math.max(0, num(options.flashMs ?? DEFAULT_FLASH_MS));
  const lastEventAtMs = Number.isFinite(Number(activity.lastEventAtMs))
    ? Number(activity.lastEventAtMs)
    : null;
  const ageMs = lastEventAtMs === null ? Number.POSITIVE_INFINITY : Math.max(0, nowMs - lastEventAtMs);
  // If the snapshot is stale (no updates) expire markers locally too.
  if (lastEventAtMs !== null && ageMs > windowMs) {
    return {
      hasActivity: false,
      recent: false,
      eventType: null,
      tags: [],
      largestOrder,
      largestSize,
      wall,
      averageOrder,
      title: wall
        ? `Largest order ${largestOrder.orderId} · size ${largestSize} · priority ${largestOrder.priority}`
        : '',
    };
  }
  const added = num(activity.addedSize);
  const removed = num(activity.removedSize);
  const removedOrders = num(activity.removedOrders);
  const addedOrders = num(activity.addedOrders);
  const changed = num(activity.changedOrders);
  const consumed = num(activity.consumedSize);
  const pulled = num(activity.pulledSize);
  const refills = num(activity.refillCount);
  const buyVolume = num(activity.buyVolume);
  const sellVolume = num(activity.sellVolume);
  const absorption =
    consumed > 0 &&
    (refills > 0 || added >= consumed * 0.5) &&
    pulled <= consumed * 1.5 + 1;
  const tags = [];
  if (absorption) {
    tags.push({
      code: 'ABS',
      kind: 'absorb',
      title: `${side === 'buy' ? 'Bid' : 'Ask'} absorption: consumed ${consumed}, added ${added}, refills ${refills}, pulled ${pulled}`,
    });
  }
  if (refills > 0) {
    tags.push({ code: 'REFILL', value: refills, kind: 'refill', title: `Replenished ${refills} time${refills === 1 ? '' : 's'}` });
  }
  if (consumed > 0) {
    tags.push({ code: 'FILL', value: consumed, kind: 'consume', title: `${consumed} consumed by aggressive trades` });
  }
  if (pulled > 0) {
    tags.push({ code: 'PULL', value: pulled, kind: 'pull', title: `${pulled} removed without matching trades` });
  }
  if (added > 0 && refills === 0 && !absorption) {
    tags.push({ code: 'ADD', value: added, kind: 'add', title: `${added} added across ${addedOrders} order${addedOrders === 1 ? '' : 's'}` });
  }
  if (changed > 0 && consumed === 0 && pulled === 0 && added === 0) {
    tags.push({ code: 'CHG', value: changed, kind: 'change', title: `${changed} order change${changed === 1 ? '' : 's'}` });
  }
  const eventType = absorption && consumed > 0 ? 'consume' : (activity.lastEventType ?? null);
  const recent = ageMs <= flashMs && (tags.length > 0 || Boolean(activity.lastEventType));
  const titleParts = [
    `MBO activity (${Math.round(windowMs / 1000)}s):`,
    `added ${added} (${addedOrders} orders), removed ${removed} (${removedOrders} orders), changed ${changed}`,
    `consumed ${consumed}, pulled ${pulled}, refills ${refills}`,
    `aggressive volume at price: buy ${buyVolume} / sell ${sellVolume}`,
  ];
  if (wall) {
    titleParts.push(`Largest order ${largestOrder.orderId} · size ${largestSize} · priority ${largestOrder.priority}`);
  }
  return {
    hasActivity: true,
    recent,
    eventType,
    tags,
    largestOrder,
    largestSize,
    wall,
    averageOrder,
    added,
    removed,
    consumed,
    pulled,
    refills,
    changed,
    addedOrders,
    removedOrders,
    buyVolume,
    sellVolume,
    absorption,
    title: titleParts.join('\n'),
  };
}
