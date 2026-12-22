// Dedicated canvas renderer for Heatmap mode: MBO/L2 liquidity heatmap,
// net-delta bubbles and inferred stop-sweep / iceberg markers.

import { formatCT, formatPriceValue, formatVolume } from './chart-core.js';
import {
  HEATMAP_MAX_VIEW_MS,
  LIQUIDITY_GAMMA,
  analyzeBucketReference,
  buildCarriedHeatmapLevels,
  buildHeatmapSignals,
  computeLoadedLiquidityRange,
  liquidityCurve,
  liquidityRampRgb,
  rgbCss,
} from './heatmap-core.js';

const COLORS = {
  bg: '#150a24',
  plotBg: 'rgba(11, 6, 20, 0.72)',
  grid: 'rgba(42, 22, 63, 0.7)',
  border: '#4a2352',
  text: '#c9a0ff',
  bright: '#e8e0f2',
  dim: '#7d6b98',
  amber: '#ffd400',
  green: '#5fe08a',
  red: '#ff5d68',
  iceberg: '#4da3ff',
  stopHigh: '#ff7b72',
  stopLow: '#79c0ff',
  gapFill: 'rgba(125, 107, 152, 0.08)',
  gapLine: 'rgba(125, 107, 152, 0.28)',
};

const AXIS_WIDTH = 84;
const LEFT_PAD = 12;
const TOP_HEIGHT = 64;
const BOTTOM_HEIGHT = 34;
const RIGHT_PAD = 10;
const BUCKET_FALLBACK_MS = 250;
const X_INTERVALS_MS = [
  250, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
];
const Y_TICK_STEPS = [1, 2, 4, 5, 10, 20, 25, 50, 100, 200, 500, 1000];
const PALETTE_STEPS = 64;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function validBucket(bucket) {
  return (
    bucket &&
    Number.isFinite(Number(bucket.timeMs)) &&
    Array.isArray(bucket.levels) &&
    Array.isArray(bucket.trades)
  );
}

function cleanBucket(raw) {
  const bandLow = Number(raw.bandLow);
  const bandHigh = Number(raw.bandHigh);
  const lastTradePrice = Number(raw.lastTradePrice);
  return {
    timeMs: Number(raw.timeMs),
    durationMs: Number.isFinite(Number(raw.durationMs)) && Number(raw.durationMs) > 0 ? Number(raw.durationMs) : BUCKET_FALLBACK_MS,
    source: raw.source === 'mbo' ? 'mbo' : 'l2',
    ...(Number.isFinite(bandLow) && Number.isFinite(bandHigh) && bandHigh >= bandLow ? { bandLow, bandHigh } : {}),
    ...(Number.isFinite(lastTradePrice) && lastTradePrice > 0 ? { lastTradePrice } : {}),
    ...(raw._live === true ? { _live: true } : {}),
    levels: Array.isArray(raw.levels) ? raw.levels : [],
    trades: Array.isArray(raw.trades) ? raw.trades : [],
    flow: Array.isArray(raw.flow) ? raw.flow : [],
  };
}

function fillRoundedRect(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
  ctx.fill();
}

function heatmapSignalKey(settings = {}) {
  return [
    settings.showBubbles !== false,
    settings.bubbleWindowMs,
    settings.bubbleMinContracts,
    settings.showStops !== false,
    settings.stopMinContracts,
    settings.stopMaxContracts,
    settings.stopRejectedOnly === true,
    settings.stopBurstMs,
    settings.stopLookbackSec,
    settings.stopMinTicks,
    settings.showIcebergs !== false,
    settings.icebergMinCycles,
    settings.icebergMinAbsorbed,
    settings.icebergMaxDistanceTicks,
  ]
    .map((value) => String(value))
    .join('|');
}

function rectsOverlap(a, b, gap = 2) {
  return !(
    a.x + a.w + gap <= b.x ||
    b.x + b.w + gap <= a.x ||
    a.y + a.h + gap <= b.y ||
    b.y + b.h + gap <= a.y
  );
}

function formatClockMs(ms) {
  if (!Number.isFinite(ms)) return '—';
  const base = formatCT(ms / 1000, true);
  const millis = Math.floor(ms % 1000);
  return `${base}.${String(Math.abs(millis)).padStart(3, '0')}`;
}

function formatSignedContracts(value) {
  const n = Math.round(Number(value) || 0);
  return `${n > 0 ? '+' : n < 0 ? '−' : ''}${formatVolume(Math.abs(n))}`;
}

function niceTimeInterval(msPerPixel) {
  for (const interval of X_INTERVALS_MS) {
    if (interval / msPerPixel >= 82) return interval;
  }
  return X_INTERVALS_MS[X_INTERVALS_MS.length - 1];
}

function niceTickStep(rowHeightPx) {
  for (const step of Y_TICK_STEPS) {
    if (step * rowHeightPx >= 22) return step;
  }
  return Y_TICK_STEPS[Y_TICK_STEPS.length - 1];
}

export class HeatmapChart {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onHover = options.onHover ?? null;
    this.onViewChange = options.onViewChange ?? null;
    this.onNeedHistory = options.onNeedHistory ?? null;
    this.buckets = [];
    this.bucketByTime = new Map();
    this.refs = new Map();
    this.signals = { bubbles: [], stops: [], icebergs: [] };
    this.priceTrace = [];
    this.signalKey = '';
    this.loadedLiquidityRange = { min: 0, max: 1, count: 0 };
    this.instrument = null;
    this.settings = null;
    this.status = null;
    this.hasMore = false;
    this.historyLoading = false;
    this.lastPrice = null;
    this.lastTradeTimeMs = null;
    this.followLive = true;
    this.viewEndMs = null;
    this.viewDurationMs = null;
    this.priceZoom = 1;
    // Sticky vertical price-window centre (in ticks). It stays put until price
    // actually leaves the visible range, then scrolls just enough to stay in view.
    this.priceCenterTick = null;
    this.priceManual = false;
    this.layout = null;
    this.hover = null;
    this.pointer = { x: 0, y: 0, inside: false };
    this.dragging = null;
    this.lastHistoryRequestedFor = null;
    this._onPointerDown = (e) => this.handlePointerDown(e);
    this._onPointerMove = (e) => this.handlePointerMove(e);
    this._onPointerUp = (e) => this.handlePointerUp(e);
    this._onPointerLeave = () => this.handlePointerLeave();
    this._onWheel = (e) => this.handleWheel(e);
    this._onDblClick = () => this.resetView();
    canvas.addEventListener('pointerdown', this._onPointerDown);
    canvas.addEventListener('pointermove', this._onPointerMove);
    canvas.addEventListener('pointerup', this._onPointerUp);
    canvas.addEventListener('pointercancel', this._onPointerUp);
    canvas.addEventListener('pointerleave', this._onPointerLeave);
    canvas.addEventListener('wheel', this._onWheel, { passive: false });
    canvas.addEventListener('dblclick', this._onDblClick);
  }

  destroy() {
    const canvas = this.canvas;
    canvas.removeEventListener('pointerdown', this._onPointerDown);
    canvas.removeEventListener('pointermove', this._onPointerMove);
    canvas.removeEventListener('pointerup', this._onPointerUp);
    canvas.removeEventListener('pointercancel', this._onPointerUp);
    canvas.removeEventListener('pointerleave', this._onPointerLeave);
    canvas.removeEventListener('wheel', this._onWheel);
    canvas.removeEventListener('dblclick', this._onDblClick);
  }

  get heatmapSettings() {
    return this.settings?.heatmap ?? {};
  }

  tickSize() {
    const tick = Number(this.instrument?.tickSize);
    return Number.isFinite(tick) && tick > 0 ? tick : 0.25;
  }

  precision() {
    const p = this.instrument?.pricePrecision;
    return Number.isInteger(p) ? p : 2;
  }

  dataBounds() {
    if (this.buckets.length === 0) return null;
    const first = this.buckets[0];
    const last = this.buckets[this.buckets.length - 1];
    return { startMs: first.timeMs, endMs: last.timeMs + last.durationMs };
  }

  setData({ buckets, instrument, settings, status, preserveView = false }) {
    this.instrument = instrument ?? this.instrument;
    this.settings = settings ?? this.settings;
    if (status !== undefined) this.status = status;
    const previousStart = this.buckets.length ? this.buckets[0].timeMs : null;
    const map = new Map();
    for (const raw of Array.isArray(buckets) ? buckets : []) {
      if (!validBucket(raw)) continue;
      const bucket = cleanBucket(raw);
      map.set(bucket.timeMs, bucket);
    }
    this.bucketByTime = map;
    this.buckets = [...map.values()].sort((a, b) => a.timeMs - b.timeMs);
    if (!preserveView) {
      this.followLive = true;
      this.viewEndMs = null;
      this.viewDurationMs = null;
      this.priceZoom = 1;
      this.priceCenterTick = null;
      this.priceManual = false;
      this.hover = null;
      this.onHover?.(null);
    }
    if (previousStart !== (this.buckets.length ? this.buckets[0].timeMs : null)) {
      this.lastHistoryRequestedFor = null;
    }
    this.rebuildDerived();
    this.notifyView();
    this.render();
  }

  upsertBuckets(incoming, { preserveView = true } = {}) {
    const list = Array.isArray(incoming) ? incoming : [];
    if (list.length === 0) return;
    const previousStart = this.buckets.length ? this.buckets[0].timeMs : null;
    let changed = false;
    for (const raw of list) {
      if (!validBucket(raw)) continue;
      const bucket = cleanBucket(raw);
      this.bucketByTime.set(bucket.timeMs, bucket);
      changed = true;
    }
    if (!changed) return;
    this.buckets = [...this.bucketByTime.values()].sort((a, b) => a.timeMs - b.timeMs);
    if (previousStart !== (this.buckets.length ? this.buckets[0].timeMs : null)) {
      this.lastHistoryRequestedFor = null;
    }
    if (!preserveView) {
      this.followLive = true;
      this.viewEndMs = null;
    }
    this.rebuildDerived();
    this.notifyView();
    this.render();
  }

  setSettings(settings) {
    this.settings = settings ?? this.settings;
    // Brightness/scale/depth changes only affect painting; rebuild bubbles and
    // inferred markers only when a signal-relevant setting actually changed.
    const nextKey = heatmapSignalKey(this.heatmapSettings);
    if (nextKey !== this.signalKey) this.rebuildDerived();
    this.render();
  }

  setStatus(status) {
    this.status = status ? { ...(this.status ?? {}), ...status } : this.status;
    this.render();
  }

  setHasMore(hasMore) {
    this.hasMore = hasMore === true;
  }

  setHistoryLoading(loading) {
    this.historyLoading = loading === true;
    this.render();
  }

  setLivePrice(price, timeMs = null) {
    const p = Number(price);
    this.lastPrice = Number.isFinite(p) && p > 0 ? p : null;
    const t = Number(timeMs);
    this.lastTradeTimeMs = Number.isFinite(t) && t > 0 ? t : null;
  }

  rebuildDerived() {
    const tickSize = this.tickSize();
    this.refs = analyzeBucketReference(this.buckets, tickSize);
    this.signals = buildHeatmapSignals(this.buckets, this.heatmapSettings, this.instrument);
    // Color scale spans every price across all loaded data so panning or
    // zooming the vertical price view never causes color shifts.
    this.loadedLiquidityRange = computeLoadedLiquidityRange(this.buckets, 0.98);
    this.priceTrace = this.buildPriceTrace();
    this.signalKey = heatmapSignalKey(this.heatmapSettings);
  }

  /**
   * Continuous traded-price trace (one carried-forward point per bucket, placed
   * at bucket end) so the chart can draw an unbroken thick white price line
   * across quiet periods, coarse history columns and price gaps.
   */
  buildPriceTrace() {
    const trace = [];
    let lastPrice = null;
    for (const bucket of this.buckets) {
      let bestPrice = null;
      let bestVolume = -1;
      let bestDistance = Infinity;
      for (const cell of bucket.trades) {
        if (!cell) continue;
        const price = Number(cell.price);
        if (!Number.isFinite(price) || price <= 0) continue;
        const volume = Math.max(0, Number(cell.buy) || 0) + Math.max(0, Number(cell.sell) || 0) + Math.max(0, Number(cell.unknown) || 0);
        if (volume <= 0) continue;
        const distance = lastPrice === null ? 0 : Math.abs(price - lastPrice);
        if (volume > bestVolume || (volume === bestVolume && distance < bestDistance)) {
          bestPrice = price;
          bestVolume = volume;
          bestDistance = distance;
        }
      }
      const recordedLast = Number(bucket.lastTradePrice);
      if (Number.isFinite(recordedLast) && recordedLast > 0) lastPrice = recordedLast;
      else if (bestPrice !== null) lastPrice = bestPrice;
      if (lastPrice !== null) {
        trace.push({ timeMs: bucket.timeMs + bucket.durationMs, price: lastPrice });
      }
    }
    return trace;
  }

  notifyView() {
    this.onViewChange?.({ followLive: this.followLive });
  }

  setFollowLive(value) {
    const next = value === true;
    if (this.followLive === next) return;
    this.followLive = next;
    this.notifyView();
  }

  resetView() {
    this.followLive = true;
    this.viewEndMs = null;
    this.viewDurationMs = null;
    this.priceZoom = 1;
    this.priceCenterTick = null;
    this.priceManual = false;
    this.notifyView();
    this.render();
  }

  goLive() {
    this.followLive = true;
    this.viewEndMs = null;
    this.priceCenterTick = null;
    this.priceManual = false;
    this.notifyView();
    this.render();
  }

  getViewDurationMs() {
    const bounds = this.dataBounds();
    const span = bounds ? Math.max(BUCKET_FALLBACK_MS, bounds.endMs - bounds.startMs) : 60_000;
    const auto = clamp(span, 5000, 300_000);
    return Number.isFinite(this.viewDurationMs)
      ? clamp(this.viewDurationMs, 2000, HEATMAP_MAX_VIEW_MS)
      : auto;
  }

  /** Current time window (used by the app to size older-history requests). */
  getViewState() {
    const layout = this.layout;
    if (layout) {
      return {
        viewStart: layout.viewStart,
        viewEnd: layout.viewEnd,
        duration: layout.duration,
        followLive: this.followLive,
      };
    }
    return { duration: this.getViewDurationMs(), followLive: this.followLive };
  }

  zoomPrice(factor) {
    const f = Number(factor);
    if (!Number.isFinite(f) || f <= 0) return;
    this.priceZoom = clamp((Number(this.priceZoom) || 1) * f, 0.25, 32);
    if (!this.priceManual) this.priceCenterTick = null;
    this.render();
  }

  zoomTime(factor, anchorTime = null) {
    const f = Number(factor);
    const base = this.layout;
    if (!Number.isFinite(f) || f <= 0 || !base) return;
    const nextDuration = clamp(base.duration * f, 2000, HEATMAP_MAX_VIEW_MS);
    this.viewDurationMs = nextDuration;
    if (this.followLive) {
      this.viewEndMs = null;
    } else {
      const anchor = Number.isFinite(Number(anchorTime)) ? Number(anchorTime) : base.viewEnd;
      this.viewEndMs = anchor + (base.viewEnd - anchor) * (nextDuration / base.duration);
    }
    this.render();
  }

  visibleLayout(cssWidth, cssHeight) {
    const bounds = this.dataBounds();
    if (!bounds) return null;
    const plotLeft = LEFT_PAD;
    const plotRight = cssWidth - AXIS_WIDTH;
    const plotTop = TOP_HEIGHT;
    const plotBottom = cssHeight - BOTTOM_HEIGHT;
    const plotWidth = plotRight - plotLeft;
    const plotHeight = plotBottom - plotTop;
    if (plotWidth < 40 || plotHeight < 40) return null;
    const dataSpan = Math.max(BUCKET_FALLBACK_MS, bounds.endMs - bounds.startMs);
    const autoDuration = clamp(dataSpan, 5000, 300_000);
    const maxDuration = HEATMAP_MAX_VIEW_MS;
    let duration = Number.isFinite(this.viewDurationMs) ? this.viewDurationMs : autoDuration;
    duration = clamp(duration, 2000, maxDuration);
    let viewEnd;
    if (this.followLive) {
      viewEnd = bounds.endMs;
    } else {
      const minEnd = Math.min(bounds.endMs, bounds.startMs + duration);
      viewEnd = clamp(Number.isFinite(this.viewEndMs) ? this.viewEndMs : bounds.endMs, minEnd, bounds.endMs);
    }
    const viewStart = viewEnd - duration;
    const timePlotRight = plotRight - RIGHT_PAD;
    const timeWidth = Math.max(1, timePlotRight - plotLeft);
    return {
      bounds,
      plotLeft,
      plotRight,
      plotTop,
      plotBottom,
      plotWidth,
      plotHeight,
      viewStart,
      viewEnd,
      duration,
      timePlotRight,
      timeWidth,
      msPerPixel: duration / timeWidth,
      timeToX: (timeMs) => plotLeft + ((timeMs - viewStart) / duration) * timeWidth,
      xToTime: (x) => viewStart + ((x - plotLeft) / timeWidth) * duration,
    };
  }

  render() {
    const canvas = this.canvas;
    const ctx = this.ctx;
    if (!ctx) return;
    const cssWidth = canvas.clientWidth || canvas.parentElement?.clientWidth || 0;
    const cssHeight = canvas.clientHeight || canvas.parentElement?.clientHeight || 0;
    if (!cssWidth || !cssHeight) return;
    const dpr = window.devicePixelRatio || 1;
    const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
    const pixelHeight = Math.max(1, Math.round(cssHeight * dpr));
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    const settings = this.heatmapSettings;
    const tickSize = this.tickSize();
    const precision = this.precision();

    if (this.buckets.length === 0) {
      this.layout = null;
      this.drawHeader(ctx, cssWidth, null);
      ctx.fillStyle = COLORS.text;
      ctx.font = '12px ui-monospace, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const msg = this.status?.error
        ? 'Heatmap unavailable'
        : this.status?.loading
          ? 'Loading liquidity heatmap…'
          : 'Waiting for liquidity data…';
      ctx.fillText(msg, cssWidth / 2, cssHeight / 2);
      if (this.status?.error) {
        ctx.fillStyle = COLORS.dim;
        ctx.font = '11px ui-monospace, Consolas, monospace';
        ctx.fillText(String(this.status.error), cssWidth / 2, cssHeight / 2 + 18);
      }
      this.onHover?.(null);
      return;
    }

    const base = this.visibleLayout(cssWidth, cssHeight);
    if (!base) {
      this.layout = null;
      return;
    }
    const { plotLeft, plotRight, plotTop, plotBottom, plotWidth, plotHeight, viewStart, viewEnd, timePlotRight, timeToX, xToTime } = base;

    const visibleBuckets = [];
    for (const bucket of this.buckets) {
      const bucketEnd = bucket.timeMs + bucket.durationMs;
      if (bucketEnd <= viewStart) continue;
      if (bucket.timeMs >= viewEnd) break;
      visibleBuckets.push(bucket);
    }

    const latestAny = this.buckets[this.buckets.length - 1];
    let latestBestBid = null;
    let latestBestAsk = null;
    let globalLatestRef = null;
    if (latestAny) {
      const refInfo = this.refs.get(latestAny.timeMs);
      if (refInfo) {
        latestBestBid = refInfo.bestBid;
        latestBestAsk = refInfo.bestAsk;
        globalLatestRef = refInfo.ref;
      }
    }

    // Fixed vertical depth band centred on the latest visible reference price.
    // Every historical column inside this band renders its recorded levels;
    // prices outside a bucket's recorded band carry forward the last recorded
    // value for that price instead of leaving a moving-edge gap.
    let depthCenter = null;
    for (let k = visibleBuckets.length - 1; k >= 0; k -= 1) {
      const ref = this.refs.get(visibleBuckets[k].timeMs)?.ref;
      if (Number.isFinite(ref)) {
        depthCenter = ref;
        break;
      }
    }
    if (!Number.isFinite(depthCenter)) depthCenter = globalLatestRef;
    if (!Number.isFinite(depthCenter)) depthCenter = Number(this.lastPrice);
    if (!Number.isFinite(depthCenter) || depthCenter <= 0) {
      this.layout = null;
      return;
    }
    const depthTicks = clamp(Number(settings.depthTicks) || 40, 5, 200);
    const baseSpanTicks = Math.max(8, depthTicks * 2 + 4);
    const priceZoom = clamp(Number(this.priceZoom) || 1, 0.25, 32);
    const visibleSpanTicks = Math.max(4, baseSpanTicks / priceZoom);
    // Sticky vertical window: stay put while price is inside the visible range.
    // Only when price actually moves above the top or below the bottom do we
    // scroll just enough to bring it back inside with a small edge margin.
    const halfSpanTicks = visibleSpanTicks / 2;
    const latestPriceTick = depthCenter / tickSize;
    let centerTick = Number.isFinite(this.priceCenterTick) ? this.priceCenterTick : latestPriceTick;
    if (!this.priceManual) {
      const edgeMargin = clamp(visibleSpanTicks * 0.08, 1, 10);
      if (latestPriceTick > centerTick + halfSpanTicks) {
        // Price left above the top: scroll up just enough to put it edgeMargin
        // below the new top edge (minimal shift + small hysteresis margin).
        centerTick = latestPriceTick + edgeMargin - halfSpanTicks;
      } else if (latestPriceTick < centerTick - halfSpanTicks) {
        // Price left below the bottom: scroll down just enough to put it
        // edgeMargin above the new bottom edge.
        centerTick = latestPriceTick - edgeMargin + halfSpanTicks;
      }
    }
    this.priceCenterTick = centerTick;
    const visibleMaxPrice = (centerTick + halfSpanTicks) * tickSize;
    const visibleMinPrice = (centerTick - halfSpanTicks) * tickSize;
    const priceSpan = visibleMaxPrice - visibleMinPrice;
    const rowHeight = plotHeight / visibleSpanTicks;
    const priceToY = (price) => plotTop + ((visibleMaxPrice - price) / priceSpan) * plotHeight;
    const yToPrice = (y) => visibleMaxPrice - ((y - plotTop) / plotHeight) * priceSpan;

    const carriedLevels = buildCarriedHeatmapLevels(this.buckets, {
      priceLow: visibleMinPrice,
      priceHigh: visibleMaxPrice,
      fromTimeMs: viewStart,
      toTimeMs: viewEnd,
    });
    const visibleEntries = [];
    let lastRef = null;
    for (const bucket of visibleBuckets) {
      const refInfo = this.refs.get(bucket.timeMs);
      const ref = refInfo?.ref ?? lastRef;
      if (Number.isFinite(ref)) lastRef = ref;
      const rawLevels = carriedLevels.get(bucket.timeMs) ?? [];
      const levels = [];
      for (const level of rawLevels) {
        const price = Number(level.price);
        const bid = Math.max(0, Number(level.bid) || 0);
        const ask = Math.max(0, Number(level.ask) || 0);
        const total = bid + ask;
        if (!Number.isFinite(price) || price <= 0 || total <= 0) continue;
        if (price < visibleMinPrice - tickSize * 0.5 || price > visibleMaxPrice + tickSize * 0.5) continue;
        levels.push({
          price,
          bid,
          ask,
          total,
          ...(level.carried === true ? { carried: true } : {}),
        });
      }
      const trades = [];
      for (const cell of bucket.trades) {
        const price = Number(cell.price);
        const buy = Math.max(0, Number(cell.buy) || 0);
        const sell = Math.max(0, Number(cell.sell) || 0);
        const unknown = Math.max(0, Number(cell.unknown) || 0);
        if (!Number.isFinite(price) || price <= 0 || buy + sell + unknown <= 0) continue;
        if (price < visibleMinPrice - tickSize * 0.5 || price > visibleMaxPrice + tickSize * 0.5) continue;
        trades.push({ price, buy, sell, unknown, trades: Number(cell.trades) || 0 });
      }
      visibleEntries.push({ bucket, ref, levels, trades, endMs: bucket.timeMs + bucket.durationMs });
    }
    const latestVisible = visibleEntries[visibleEntries.length - 1];
    const latestRef = latestVisible?.ref ?? globalLatestRef;

    const palette = [];
    const brightness = clamp((Number(settings.brightness) || 100) / 100, 0.25, 3);
    for (let i = 0; i < PALETTE_STEPS; i += 1) {
      palette.push(rgbCss(liquidityRampRgb(liquidityCurve(i / (PALETTE_STEPS - 1)), brightness)));
    }
    // The color range spans ALL prices in the loaded data (not just the visible
    // price rows), so vertically panning/zooming never causes color shifts.
    // Auto: minimum positive liquidity detected -> 98th percentile. Fixed mode
    // keeps the detected dark-blue floor and uses the configured full-red value.
    const detectedRange = this.loadedLiquidityRange ?? { min: 0, max: 1, count: 0 };
    const scaleMin = detectedRange.count > 0 ? detectedRange.min : 0;
    const scaleMax =
      settings.scaleMode === 'fixed'
        ? detectedRange.count > 0
          ? Math.max(Math.max(1, Number(settings.scaleContracts) || 500), scaleMin)
          : Math.max(1, Number(settings.scaleContracts) || 500)
        : detectedRange.count > 0
          ? detectedRange.max
          : 1;
    const scaleSpan = scaleMax - scaleMin;
    const scaleMode = settings.scaleMode === 'fixed' ? 'fixed' : 'auto';

    const layout = {
      cssWidth,
      cssHeight,
      ...base,
      tickSize,
      precision,
      visibleMaxPrice,
      visibleMinPrice,
      priceToY,
      yToPrice,
      rowHeight,
      visibleSpanTicks,
      centerTick,
      visibleEntries,
      scaleMin,
      scaleMax,
      scaleMode,
      detectedMin: detectedRange.min,
      hitMarkers: [],
      visibleStartMs: viewStart,
      visibleEndMs: viewEnd,
    };
    this.layout = layout;

    // Plot background.
    ctx.fillStyle = COLORS.plotBg;
    ctx.fillRect(plotLeft, plotTop, plotWidth, plotHeight);
    ctx.save();
    ctx.beginPath();
    ctx.rect(plotLeft, plotTop, plotWidth, plotHeight);
    ctx.clip();

    // Recorded gaps (distinct from black = zero displayed liquidity).
    const intervals = [];
    for (const entry of visibleEntries) {
      const start = Math.max(viewStart, entry.bucket.timeMs);
      const end = Math.min(viewEnd, entry.endMs);
      if (end <= start) continue;
      if (intervals.length > 0 && start <= intervals[intervals.length - 1].end + 1) {
        intervals[intervals.length - 1].end = Math.max(intervals[intervals.length - 1].end, end);
      } else {
        intervals.push({ start, end });
      }
    }
    const drawGap = (from, to) => {
      if (to <= from) return;
      const x0 = clamp(timeToX(from), plotLeft, timePlotRight);
      const x1 = clamp(timeToX(to), plotLeft, timePlotRight);
      const width = x1 - x0;
      if (width <= 0.5) return;
      ctx.fillStyle = COLORS.gapFill;
      ctx.fillRect(x0, plotTop, width, plotHeight);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, plotTop, width, plotHeight);
      ctx.clip();
      ctx.strokeStyle = COLORS.gapLine;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = x0 - plotHeight; x < x1 + plotHeight; x += 9) {
        ctx.moveTo(x, plotBottom);
        ctx.lineTo(x + plotHeight, plotTop);
      }
      ctx.stroke();
      ctx.restore();
      if (width > 44) {
        ctx.fillStyle = 'rgba(201, 160, 255, 0.55)';
        ctx.font = '10px ui-monospace, Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('no data', x0 + width / 2, plotTop + plotHeight / 2);
      }
    };
    if (intervals.length > 0) {
      let cursor = Math.max(viewStart, base.bounds.startMs);
      for (const interval of intervals) {
        if (interval.start > cursor + 1) drawGap(cursor, interval.start);
        cursor = Math.max(cursor, interval.end);
      }
      const dataEnd = Math.min(viewEnd, base.bounds.endMs);
      if (dataEnd > cursor + 1) drawGap(cursor, dataEnd);
    }

    // Heatmap cells.
    for (const entry of visibleEntries) {
      const x0 = clamp(timeToX(entry.bucket.timeMs), plotLeft, timePlotRight);
      const x1 = clamp(timeToX(entry.endMs), plotLeft, timePlotRight);
      const width = x1 - x0;
      if (width <= 0.05) continue;
      const drawWidth = width < 0.8 ? 0.8 : width + 0.35;
      for (const level of entry.levels) {
        const yCenter = priceToY(level.price);
        if (yCenter < plotTop - rowHeight || yCenter > plotBottom + rowHeight) continue;
        const yTop = Math.max(plotTop, Math.floor(yCenter - rowHeight / 2));
        const yBottom = Math.min(plotBottom, Math.ceil(yCenter + rowHeight / 2));
        const cellHeight = Math.max(1, yBottom - yTop);
        const normalized = scaleSpan > 1e-9 ? clamp((level.total - scaleMin) / scaleSpan, 0, 1) : 0.5;
        const paletteIndex = clamp(Math.round(normalized * (PALETTE_STEPS - 1)), 0, PALETTE_STEPS - 1);
        ctx.fillStyle = palette[paletteIndex];
        ctx.fillRect(x0, yTop, drawWidth, cellHeight + 0.35);
      }
    }

    // Recorded trade prints: one dot for every traded price cell in each
    // bucket, so ticks below the bubble threshold are still clearly visible.
    for (const entry of visibleEntries) {
      if (entry.trades.length === 0) continue;
      const x = timeToX(entry.bucket.timeMs + entry.bucket.durationMs / 2);
      for (const trade of entry.trades) {
        const y = priceToY(trade.price);
        if (y < plotTop || y > plotBottom) continue;
        const total = trade.buy + trade.sell + trade.unknown;
        let color = '#d7c7ff';
        if (trade.buy > trade.sell) color = '#7ee787';
        else if (trade.sell > trade.buy) color = '#ff8a98';
        const radius = total >= 20 ? 1.9 : 1.35;
        ctx.beginPath();
        ctx.arc(x, y, radius + 1.0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(8, 5, 16, 0.78)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
      }
    }

    // Net-delta bubbles.
    const bubbles = [];
    if (settings.showBubbles !== false) {
      for (const bubble of this.signals.bubbles) {
        if (bubble.timeMs + bubble.windowMs < viewStart || bubble.timeMs > viewEnd) continue;
        const y = priceToY(bubble.price);
        if (y < plotTop - 20 || y > plotBottom + 20) continue;
        const x = clamp(timeToX(bubble.timeMs + bubble.windowMs / 2), plotLeft, timePlotRight);
        const radius = clamp(Math.min(bubble.radius, Math.max(4.8, rowHeight * 1.0)), 4, 16);
        // Dark halo + opaque fill + light rim keeps bubbles readable over both
        // blue and red liquidity cells. Net delta is shown in the tooltip;
        // size encodes magnitude so columns do not become walls of text.
        ctx.beginPath();
        ctx.arc(x, y, radius + 1.8, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(8, 5, 16, 0.82)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fillStyle = bubble.side === 'buy' ? '#1fd36b' : '#ff3d57';
        ctx.fill();
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = bubble.side === 'buy' ? '#d8ffe8' : '#ffe0e5';
        ctx.stroke();
        bubbles.push({ x, y, radius, bubble });
      }
      for (const item of bubbles) {
        layout.hitMarkers.push({
          kind: 'circle',
          x: item.x,
          y: item.y,
          radius: item.radius,
          info: { kind: 'bubble', bubble: item.bubble },
        });
      }
    }

    // Continuous thick white traded-price line, drawn ON TOP of bubbles so it
    // is always visible. The trace carries the last representative trade price
    // through every bucket, so quiet periods and gaps stay connected.
    const pricePath = new Path2D();
    if (this.priceTrace.length > 0) {
      const trace = this.priceTrace;
      const firstTime = trace[0].timeMs;
      const lastTime = trace[trace.length - 1].timeMs;
      const traceStart = Math.max(viewStart, firstTime);
      const traceEnd = Math.min(viewEnd, lastTime);
      if (traceEnd >= traceStart) {
        const priceAt = (timeMs) => {
          if (timeMs <= trace[0].timeMs) return trace[0].price;
          if (timeMs >= trace[trace.length - 1].timeMs) return trace[trace.length - 1].price;
          let lo = 0;
          let hi = trace.length - 1;
          while (lo + 1 < hi) {
            const mid = (lo + hi) >> 1;
            if (trace[mid].timeMs <= timeMs) lo = mid;
            else hi = mid;
          }
          const a = trace[lo];
          const b = trace[hi];
          const span = b.timeMs - a.timeMs || 1;
          return a.price + (b.price - a.price) * clamp((timeMs - a.timeMs) / span, 0, 1);
        };
        pricePath.moveTo(timeToX(traceStart), priceToY(priceAt(traceStart)));
        let index = 0;
        while (index < trace.length && trace[index].timeMs <= traceStart) index += 1;
        for (; index < trace.length; index += 1) {
          const point = trace[index];
          if (point.timeMs >= traceEnd) break;
          pricePath.lineTo(timeToX(point.timeMs), priceToY(point.price));
        }
        pricePath.lineTo(timeToX(traceEnd), priceToY(priceAt(traceEnd)));
        ctx.save();
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = 'rgba(6, 4, 12, 0.92)';
        ctx.lineWidth = 7;
        ctx.stroke(pricePath);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 3.8;
        ctx.stroke(pricePath);
        ctx.restore();
      }
    }

    // Inferred stop and iceberg markers on collision-avoided lanes.
    this.drawMarkers(ctx, layout, { viewStart, viewEnd });
    ctx.restore();

    // Axes/grid first, then price pills on top of the axis so labels collide
    // gracefully with the price scale.
    this.drawAxes(ctx, layout);

    // Last price / best bid / ask reference lines (drawn after restoring so
    // the right-axis pills are not clipped to the plot rectangle).
    const drawPriceLine = (price, color, dashed, label, thick = false) => {
      if (!Number.isFinite(price)) return;
      const y = priceToY(price);
      if (y < plotTop || y > plotBottom) return;
      ctx.save();
      ctx.lineCap = 'round';
      if (thick) {
        ctx.strokeStyle = 'rgba(6, 4, 12, 0.9)';
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(plotLeft, y);
        ctx.lineTo(plotRight, y);
        ctx.stroke();
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = thick ? 2.2 : 1;
      ctx.setLineDash(dashed ? [4, 4] : []);
      ctx.beginPath();
      ctx.moveTo(plotLeft, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();
      ctx.restore();
      ctx.font = '600 9px ui-monospace, Consolas, monospace';
      const pillWidth = Math.min(AXIS_WIDTH - 6, Math.ceil(ctx.measureText(label).width) + 12);
      const pillX = plotRight + 3;
      ctx.fillStyle = 'rgba(21, 10, 36, 0.92)';
      fillRoundedRect(ctx, pillX, y - 8, pillWidth, 16, 3);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.strokeRect(pillX + 0.5, y - 7.5, pillWidth - 1, 15);
      ctx.fillStyle = color;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, pillX + 5, y + 0.5);
    };
    if (latestBestBid !== null && Number.isFinite(latestBestBid)) {
      drawPriceLine(latestBestBid, 'rgba(126, 231, 135, 0.75)', true, `BID ${formatPriceValue(latestBestBid, precision)}`);
    }
    if (latestBestAsk !== null && Number.isFinite(latestBestAsk)) {
      drawPriceLine(latestBestAsk, 'rgba(255, 107, 138, 0.75)', true, `ASK ${formatPriceValue(latestBestAsk, precision)}`);
    }
    const lastPriceForLine = Number.isFinite(Number(this.lastPrice))
      ? Number(this.lastPrice)
      : latestVisible
        ? Number(latestRef)
        : null;
    const lastLabel =
      lastPriceForLine !== null && Number.isFinite(lastPriceForLine)
        ? `LAST ${formatPriceValue(lastPriceForLine, precision)}`
        : '';
    if (lastLabel) drawPriceLine(lastPriceForLine, '#ffffff', false, lastLabel, true);

    // Header/status/legend.
    this.drawHeader(ctx, cssWidth, layout);

    // Hover based on last pointer location.
    if (this.pointer.inside && !this.dragging) this.updateHoverFromPointer();
    else this.onHover?.(null);

    this.maybeRequestHistory(base);
  }

  drawMarkers(ctx, layout, { viewStart, viewEnd }) {
    const settings = this.heatmapSettings;
    const { plotLeft, plotRight, plotTop, plotBottom, priceToY, rowHeight, timeToX } = layout;
    const placed = [];
    const hitMarkers = layout.hitMarkers;
    const lanesAbove = [0, -1, 1, -2, 2, -3, 3, -4, 4];
    const lanesBelow = [0, 1, -1, 2, -2, 3, -3, 4, -4];

    const drawLabel = (opts) => {
      // opts: text, xCenter, yAnchor, side ('above'|'below'), color, info, dimmed
      const { text, xCenter, yAnchor, side, color, info, dimmed } = opts;
      ctx.save();
      ctx.font = '600 10px ui-monospace, Consolas, monospace';
      const textWidth = ctx.measureText(text).width;
      const width = Math.ceil(textWidth) + 14;
      const height = 18;
      const x = clamp(xCenter - width / 2, plotLeft + 2, plotRight - width - 2);
      const lanes = side === 'above' ? lanesAbove : lanesBelow;
      const laneGap = Math.max(height + 2, Math.min(22, rowHeight + 4));
      let chosen = null;
      for (const lane of lanes) {
        const cy = yAnchor + (side === 'above' ? -11 : 11) + lane * laneGap;
        const y = cy - height / 2;
        if (y < plotTop + 2 || y + height > plotBottom - 2) continue;
        const rect = { x, y, w: width, h: height };
        if (placed.some((other) => rectsOverlap(rect, other, 2))) continue;
        chosen = { x, y, w: width, h: height, cy };
        break;
      }
      if (!chosen) {
        ctx.restore();
        return;
      }
      placed.push(chosen);
      // Connector from the actual price/time anchor to the pill.
      ctx.strokeStyle = dimmed ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xCenter, yAnchor);
      ctx.lineTo(clamp(xCenter, chosen.x + 4, chosen.x + chosen.w - 4), side === 'above' ? chosen.y + chosen.h : chosen.y);
      ctx.stroke();
      ctx.fillStyle = dimmed ? 'rgba(16, 10, 26, 0.78)' : 'rgba(16, 10, 26, 0.92)';
      fillRoundedRect(ctx, chosen.x, chosen.y, chosen.w, chosen.h, 4);
      ctx.strokeStyle = color;
      ctx.globalAlpha = dimmed ? 0.65 : 1;
      ctx.lineWidth = 1;
      ctx.strokeRect(chosen.x + 0.5, chosen.y + 0.5, chosen.w - 1, chosen.h - 1);
      ctx.fillStyle = color;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, chosen.x + chosen.w / 2, chosen.cy + 0.5);
      ctx.restore();
      hitMarkers.push({
        kind: 'rect',
        x: chosen.x,
        y: chosen.y,
        w: chosen.w,
        h: chosen.h,
        info,
      });
    };

    if (settings.showStops !== false) {
      for (const marker of this.signals.stops) {
        const anchorTime = marker.endTimeMs ?? marker.timeMs;
        if (anchorTime < viewStart || anchorTime > viewEnd) continue;
        const y = priceToY(marker.price);
        if (y < plotTop - 4 || y > plotBottom + 4) continue;
        const x = clamp(timeToX(anchorTime), plotLeft + 12, plotRight - 12);
        const above = marker.side === 'high';
        const color = above ? COLORS.stopHigh : COLORS.stopLow;
        const arrow = above ? '↑' : '↓';
        const text = `STOP${arrow} ${formatVolume(marker.contracts)}`;
        drawLabel({
          text,
          xCenter: x,
          yAnchor: y,
          side: above ? 'above' : 'below',
          color,
          kind: 'stop',
          dimmed: marker.rejected !== true,
          info: { kind: 'stop', marker },
        });
      }
    }

    if (settings.showIcebergs !== false) {
      for (const marker of this.signals.icebergs) {
        const anchorTime =
          marker.status === 'active' ? marker.lastUpdateMs ?? marker.startTimeMs : marker.endTimeMs ?? marker.lastUpdateMs ?? marker.startTimeMs;
        if (anchorTime < viewStart || anchorTime > viewEnd) continue;
        const y = priceToY(marker.price);
        if (y < plotTop - 4 || y > plotBottom + 4) continue;
        const x = clamp(timeToX(anchorTime), plotLeft + 16, plotRight - 16);
        const isAsk = marker.side === 'sell';
        const arrow = isAsk ? '▼' : '▲';
        const text = `${arrow} ICEBERG ${formatVolume(marker.absorbed)}`;
        drawLabel({
          text,
          xCenter: x,
          yAnchor: y,
          side: isAsk ? 'above' : 'below',
          color: COLORS.iceberg,
          kind: 'iceberg',
          dimmed: marker.status !== 'active',
          info: { kind: 'iceberg', marker },
        });
      }
    }
  }

  drawAxes(ctx, layout) {
    const { cssWidth, cssHeight, plotLeft, plotRight, plotTop, plotBottom, viewStart, viewEnd, msPerPixel, tickSize, precision, visibleMaxPrice, visibleMinPrice, visibleSpanTicks, timeToX, priceToY, rowHeight } = layout;
    const plotHeight = plotBottom - plotTop;

    // Horizontal grid and price labels.
    const tickStep = niceTickStep(rowHeight);
    const stepPrice = tickStep * tickSize;
    const firstTick = Math.ceil((visibleMinPrice - 1e-9) / stepPrice);
    const lastTick = Math.floor((visibleMaxPrice + 1e-9) / stepPrice);
    ctx.font = '600 10px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    for (let i = firstTick; i <= lastTick; i += 1) {
      const price = i * stepPrice;
      const y = priceToY(price);
      if (y < plotTop - 0.5 || y > plotBottom + 0.5) continue;
      ctx.strokeStyle = COLORS.grid;
      ctx.beginPath();
      ctx.moveTo(plotLeft, Math.round(y) + 0.5);
      ctx.lineTo(plotRight, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.fillStyle = COLORS.bright;
      ctx.textAlign = 'left';
      ctx.fillText(formatPriceValue(price, precision), plotRight + 6, y);
    }

    // Vertical grid and CT time labels.
    const interval = niceTimeInterval(msPerPixel);
    const firstTime = Math.ceil(viewStart / interval) * interval;
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'center';
    for (let time = firstTime; time <= viewEnd; time += interval) {
      const x = timeToX(time);
      if (x < plotLeft - 0.5 || x > plotRight + 0.5) continue;
      ctx.strokeStyle = COLORS.grid;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, plotTop);
      ctx.lineTo(Math.round(x) + 0.5, plotBottom);
      ctx.stroke();
      ctx.fillStyle = COLORS.dim;
      const showSeconds = interval < 60_000;
      ctx.fillText(formatCT(time / 1000, showSeconds), clamp(x, plotLeft + 24, plotRight - 24), plotBottom + 15);
    }

    // Plot border and right axis separator.
    ctx.strokeStyle = COLORS.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(plotLeft + 0.5, plotTop + 0.5, plotRight - plotLeft - 1, plotHeight - 1);
    ctx.beginPath();
    ctx.moveTo(plotRight + 0.5, plotTop);
    ctx.lineTo(plotRight + 0.5, plotBottom);
    ctx.stroke();

    // Small footer note.
    ctx.fillStyle = COLORS.dim;
    ctx.font = '9px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const footer = `depth ±${clamp(Number(this.heatmapSettings.depthTicks) || 40, 5, 200)}t · ${visibleSpanTicks.toFixed(0)} ticks visible${this.followLive ? '' : ' · paused (Live to resume)'}`;
    ctx.fillText(footer, plotLeft, cssHeight - 8);
  }

  drawHeader(ctx, cssWidth, layout) {
    const settings = this.heatmapSettings;
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = COLORS.bright;
    ctx.font = '700 12px ui-monospace, Consolas, monospace';
    ctx.fillText('LIQUIDITY HEATMAP', LEFT_PAD, 15);

    // Liquidity gradient legend.
    const gradX = LEFT_PAD + 152;
    const gradY = 10;
    const gradW = 104;
    const gradH = 9;
    for (let i = 0; i < gradW; i += 1) {
      const t = i / (gradW - 1);
      ctx.fillStyle = rgbCss(liquidityRampRgb(liquidityCurve(t), 1));
      ctx.fillRect(gradX + i, gradY, 1, gradH);
    }
    ctx.strokeStyle = COLORS.border;
    ctx.strokeRect(gradX + 0.5, gradY + 0.5, gradW - 1, gradH - 1);
    ctx.fillStyle = COLORS.dim;
    ctx.font = '9px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillText('low', gradX - 21, 15);
    ctx.fillText('high', gradX + gradW + 5, 15);

    const latestSource = layout?.visibleEntries?.length
      ? layout.visibleEntries[layout.visibleEntries.length - 1].bucket.source
      : this.buckets.length
        ? this.buckets[this.buckets.length - 1].source
        : null;
    const mboState = this.status?.mbo?.state ?? null;
    const l2Fallback = latestSource === 'l2';
    const statusText = l2Fallback
      ? 'L2 FALLBACK · inferred markers off'
      : mboState && mboState !== 'synced'
        ? `MBO ${String(mboState).toUpperCase()}`
        : 'MBO liquidity · inferred markers';
    const statusColor = l2Fallback ? '#f5a623' : mboState && mboState !== 'synced' ? '#f5a623' : COLORS.green;
    ctx.font = '600 9px ui-monospace, Consolas, monospace';
    const statusWidth = Math.ceil(ctx.measureText(statusText).width) + 14;
    const statusX = gradX + gradW + 28;
    if (statusX + statusWidth < cssWidth - 360) {
      ctx.fillStyle = 'rgba(18, 10, 30, 0.9)';
      fillRoundedRect(ctx, statusX, 7, statusWidth, 16, 3);
      ctx.strokeStyle = statusColor;
      ctx.strokeRect(statusX + 0.5, 7.5, statusWidth - 1, 15);
      ctx.fillStyle = statusColor;
      ctx.textAlign = 'center';
      ctx.fillText(statusText, statusX + statusWidth / 2, 15.5);
    }

    // Second legend row: bubbles and inferred markers.
    ctx.font = '9px ui-monospace, Consolas, monospace';
    ctx.textAlign = 'left';
    let x = LEFT_PAD;
    const y = 38;
    const legendItem = (color, text, kind) => {
      if (x + 10 + ctx.measureText(text).width > cssWidth - AXIS_WIDTH - 4) return;
      if (kind === 'bubble') {
        ctx.beginPath();
        ctx.arc(x + 4, y, 3.5, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        x += 12;
      } else {
        ctx.fillStyle = color;
        ctx.font = '700 9px ui-monospace, Consolas, monospace';
        ctx.fillText(kind === 'arrow' ? '▲▼' : '●', x, y);
        x += ctx.measureText(kind === 'arrow' ? '▲▼' : '●').width + 4;
      }
      ctx.fillStyle = COLORS.dim;
      ctx.font = '9px ui-monospace, Consolas, monospace';
      ctx.fillText(text, x, y);
      x += ctx.measureText(text).width + 14;
    };
    if (settings.showBubbles !== false) {
      legendItem(COLORS.green, 'buy Δ bubble', 'bubble');
      legendItem(COLORS.red, 'sell Δ bubble', 'bubble');
    }
    if (settings.showStops !== false) {
      legendItem(COLORS.stopHigh, 'STOP↑/↓ inferred sweep', 'text');
    }
    if (settings.showIcebergs !== false) {
      legendItem(COLORS.iceberg, 'ICEBERG inferred refill', 'arrow');
    }
    if (this.historyLoading) {
      ctx.fillStyle = COLORS.amber;
      ctx.textAlign = 'right';
      ctx.fillText('loading older history…', cssWidth - AXIS_WIDTH - 6, y);
    }
    ctx.restore();
  }

  // ---------- Interaction ----------

  eventPoint(event) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  insidePlot(point) {
    const l = this.layout;
    return l && point.x >= l.plotLeft && point.x <= l.plotRight && point.y >= l.plotTop && point.y <= l.plotBottom;
  }

  handlePointerDown(event) {
    if (event.button !== undefined && event.button !== 0) return;
    const point = this.eventPoint(event);
    if (!this.insidePlot(point)) return;
    const base = this.layout;
    this.dragging = {
      pointerId: event.pointerId,
      startX: point.x,
      startY: point.y,
      viewEndMs: base.viewEnd,
      duration: base.duration,
      priceCenterTick: Number.isFinite(base.centerTick) ? base.centerTick : 0,
      moved: false,
    };
    try {
      this.canvas.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore capture errors
    }
  }

  handlePointerMove(event) {
    const point = this.eventPoint(event);
    this.pointer = { x: point.x, y: point.y, inside: true };
    if (this.dragging) {
      const dx = point.x - this.dragging.startX;
      const dy = point.y - this.dragging.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) this.dragging.moved = true;
      if (this.dragging.moved && this.layout) {
        const base = this.layout;
        const msPerPx = this.dragging.duration / base.timeWidth;
        this.viewDurationMs = this.dragging.duration;
        this.viewEndMs = this.dragging.viewEndMs - dx * msPerPx;
        this.setFollowLive(false);
        this.priceCenterTick =
          this.dragging.priceCenterTick + (dy / base.plotHeight) * base.visibleSpanTicks;
        this.priceManual = true;
        this.render();
      }
      return;
    }
    this.updateHoverFromPointer();
  }

  handlePointerUp(event) {
    if (!this.dragging) return;
    const drag = this.dragging;
    this.dragging = null;
    try {
      this.canvas.releasePointerCapture?.(event.pointerId ?? drag.pointerId);
    } catch {
      // ignore
    }
    if (drag.moved) this.render();
  }

  handlePointerLeave() {
    this.pointer.inside = false;
    if (!this.dragging) {
      this.onHover?.(null);
    }
  }

  handleWheel(event) {
    if (!this.layout) return;
    event.preventDefault();
    const point = this.eventPoint(event);
    const base = this.layout;
    const inPlot = this.insidePlot(point);
    const inPriceAxis =
      point.x > base.plotRight &&
      point.x <= base.cssWidth &&
      point.y >= base.plotTop &&
      point.y <= base.plotBottom;
    if (!inPlot && !inPriceAxis) return;
    const deltaY = Number(event.deltaY) || 0;
    const deltaX = Number(event.deltaX) || 0;
    // Vertical price-axis zoom: wheel directly over the price scale (no
    // modifier required), or Ctrl/Alt/Meta + wheel anywhere over the chart.
    if (inPriceAxis || event.ctrlKey || event.altKey || event.metaKey) {
      this.zoomPrice(Math.exp(-deltaY * 0.0015));
      return;
    }
    if (!inPlot) return;
    if (event.shiftKey || Math.abs(deltaX) > Math.abs(deltaY)) {
      const delta = Math.abs(deltaX) > Math.abs(deltaY) ? deltaX : deltaY;
      const ms = delta * base.msPerPixel;
      this.viewDurationMs = base.duration;
      this.viewEndMs = base.viewEnd + ms;
      this.setFollowLive(false);
      this.render();
      return;
    }
    // Horizontal time zoom. Follow mode anchors at the right edge; paused view
    // zooms around the pointer time so the inspected period stays in place.
    const anchorTime = this.followLive ? base.viewEnd : base.xToTime(point.x);
    this.zoomTime(Math.exp(deltaY * 0.0015), anchorTime);
  }

  updateHoverFromPointer() {
    const l = this.layout;
    if (!l) {
      this.onHover?.(null);
      return;
    }
    const { x, y } = this.pointer;
    if (x < l.plotLeft || x > l.plotRight || y < l.plotTop || y > l.plotBottom) {
      if (this.hover?.kind !== 'none') {
        this.hover = { kind: 'none' };
        this.onHover?.(null);
      }
      return;
    }
    const precision = l.precision;
    // Marker/bubble hit test first (topmost last drawn).
    for (let i = l.hitMarkers.length - 1; i >= 0; i -= 1) {
      const hit = l.hitMarkers[i];
      let inside = false;
      if (hit.kind === 'circle') {
        inside = Math.hypot(x - hit.x, y - hit.y) <= hit.radius + 2;
      } else if (hit.kind === 'rect') {
        inside = x >= hit.x && x <= hit.x + hit.w && y >= hit.y && y <= hit.y + hit.h;
      }
      if (!inside) continue;
      const info = hit.info;
      let text = '';
      if (info.kind === 'bubble') {
        const b = info.bubble;
        text = [
          `DELTA BUBBLE · ${b.side === 'buy' ? 'BUY' : 'SELL'} NET ${formatSignedContracts(b.netDelta)}`,
          `${formatClockMs(b.timeMs)}–${formatClockMs(b.timeMs + b.windowMs).slice(-12)} CT · ${formatPriceValue(b.price, precision)}`,
          `buy ${formatVolume(b.buy)} · sell ${formatVolume(b.sell)} · unknown ${formatVolume(b.unknown)} · ${formatVolume(b.trades)} trades`,
          'Net-delta bubbles aggregate trades at each price over the selected window (buys − sells).',
        ].join('\n');
      } else if (info.kind === 'stop') {
        const m = info.marker;
        const isHigh = m.side === 'high';
        text = [
          `STOP${isHigh ? '↑' : '↓'} ${formatVolume(m.contracts)} · ${m.rejected ? 'REJECTED' : 'SWEEP'} (inferred)`,
          `${isHigh ? 'Suspected short stops above' : 'Suspected long stops below'} ${formatPriceValue(m.triggerPrice, precision)} → extreme ${formatPriceValue(m.price, precision)}`,
          `${formatClockMs(m.startTimeMs)}–${formatClockMs(m.endTimeMs).slice(-12)} CT · ${m.ticks} ticks`,
          `MBO consumed ${formatVolume(m.consumed)} · replenished ${formatVolume(m.replenished)} · pulled ${formatVolume(m.pulled)}`,
          `consumed/contracts ${(m.consumedRatio * 100).toFixed(0)}% · refill/consumed ${(m.refillRatio * 100).toFixed(0)}%`,
          'Inferred from aggressive trades and MBO liquidity consumption. Resting stop orders are not published by Rithmic.',
        ].join('\n');
      } else if (info.kind === 'iceberg') {
        const m = info.marker;
        const isAsk = m.side === 'sell';
        text = [
          `${isAsk ? '▼ ASK-SIDE' : '▲ BID-SIDE'} ICEBERG ${formatVolume(m.absorbed)} (inferred)`,
          `${formatClockMs(m.startTimeMs)}–${m.status === 'active' ? 'active' : formatClockMs(m.endTimeMs ?? m.lastUpdateMs).slice(-12)} CT · ${formatPriceValue(m.price, precision)}`,
          `${formatVolume(m.cycles)} consumption/refill cycles · replenished ${formatVolume(m.replenished)} · pulled ${formatVolume(m.pulled)}`,
          `pull ratio ${(m.pullRatio * 100).toFixed(0)}% · max visible ${formatVolume(m.maxVisible)}`,
          'Inferred from repeated MBO consumption followed by replenishment at the same price. Hidden iceberg size and participant identity are not published.',
        ].join('\n');
      }
      this.hover = { kind: 'marker', text };
      this.onHover?.({ text });
      return;
    }

    // Time cell lookup.
    const timeMs = l.xToTime(x);
    let entry = null;
    for (const candidate of l.visibleEntries) {
      if (timeMs >= candidate.bucket.timeMs && timeMs < candidate.endMs) {
        entry = candidate;
        break;
      }
    }
    if (!entry) {
      const text = [
        `NO HEATMAP DATA · recorded gap`,
        `${formatClockMs(timeMs)} CT`,
        'Black inside recorded columns means zero visible liquidity; hatching means no recorded book (disconnect/resync or before recording began).',
      ].join('\n');
      this.hover = { kind: 'gap', text };
      this.onHover?.({ text });
      return;
    }
    const hoverPrice = l.yToPrice(y);
    const level = nearestBy(entry.levels, hoverPrice);
    const trade = nearestBy(entry.trades, hoverPrice);
    const flowCell = nearestFlow(entry.bucket.flow, hoverPrice);
    const rowTolerance = Math.max(l.rowHeight * 0.85, l.tickSize * 0.8);
    const levelNear = level && Math.abs(level.price - hoverPrice) <= rowTolerance ? level : null;
    const tradeNear = trade && Math.abs(trade.price - hoverPrice) <= rowTolerance ? trade : null;
    const flowNear = flowCell && Math.abs(flowCell.price - hoverPrice) <= rowTolerance ? flowCell : null;
    const anchorPrice = levelNear?.price ?? tradeNear?.price ?? flowNear?.price ?? Math.round(hoverPrice / l.tickSize) * l.tickSize;
    const lines = [
      `TIME ${formatClockMs(entry.bucket.timeMs)}–${formatClockMs(entry.endMs).slice(-12)} CT · ${entry.bucket.source === 'mbo' ? 'MBO' : 'L2 fallback'}`,
      `PRICE ${formatPriceValue(anchorPrice, precision)}` +
        (levelNear
          ? ` · BID ${formatVolume(levelNear.bid)} · ASK ${formatVolume(levelNear.ask)} · TOTAL ${formatVolume(levelNear.total)}${levelNear.carried ? ' (carried from prior recorded value)' : ''}`
          : ' · no resting liquidity'),
    ];
    if (tradeNear) {
      const net = tradeNear.buy - tradeNear.sell;
      lines.push(
        `TRADES ${formatVolume(tradeNear.trades)} · buy ${formatVolume(tradeNear.buy)} · sell ${formatVolume(tradeNear.sell)}` +
          (tradeNear.unknown > 0 ? ` · unknown ${formatVolume(tradeNear.unknown)}` : '') +
          ` · net ${formatSignedContracts(net)}`,
      );
    }
    if (flowNear && entry.bucket.source === 'mbo') {
      const bidFlow = flowNear.bidConsumed + flowNear.bidReplenished + flowNear.bidPulled + flowNear.bidCycles;
      const askFlow = flowNear.askConsumed + flowNear.askReplenished + flowNear.askPulled + flowNear.askCycles;
      if (bidFlow > 0 || askFlow > 0) {
        lines.push(
          `FLOW bid consumed ${formatVolume(flowNear.bidConsumed)} · replenished ${formatVolume(flowNear.bidReplenished)} · pulled ${formatVolume(flowNear.bidPulled)} · refills ${formatVolume(flowNear.bidCycles)}`,
        );
        lines.push(
          `FLOW ask consumed ${formatVolume(flowNear.askConsumed)} · replenished ${formatVolume(flowNear.askReplenished)} · pulled ${formatVolume(flowNear.askPulled)} · refills ${formatVolume(flowNear.askCycles)}`,
        );
      }
    }
    const totalHere = entry.levels.reduce((sum, item) => sum + item.total, 0);
    const rangeText =
      l.scaleMode === 'fixed'
        ? `dark blue = detected min ${formatVolume(l.scaleMin)}, fixed red ≥ ${formatVolume(l.scaleMax)}`
        : `dark blue = detected min ${formatVolume(l.scaleMin)}, red ≈ ${formatVolume(l.scaleMax)} (p98)`;
    lines.push(
      `Liquidity color range (all loaded prices, stable while panning): ${rangeText} contracts; low/mid compressed (γ ${LIQUIDITY_GAMMA}); column total ${formatVolume(totalHere)}`,
    );
    const text = lines.join('\n');
    this.hover = { kind: 'cell', text };
    this.onHover?.({ text });
  }

  maybeRequestHistory(base) {
    if (!this.hasMore || this.historyLoading || !this.onNeedHistory) return;
    const dataStart = base.bounds.startMs;
    if (dataStart !== this.lastHistoryRequestedFor) this.lastHistoryRequestedFor = null;
    if (this.lastHistoryRequestedFor !== null) return;
    // Request earlier data when the left edge is at/inside the earliest loaded
    // bucket (or within a few seconds of it). When zoomed out far this fires
    // with viewStart < dataStart so the blank left region is filled.
    const distanceFromStart = base.viewStart - dataStart;
    const threshold = clamp(base.duration * 0.03, 500, 5000);
    if (distanceFromStart > threshold) return;
    const beforeMs = dataStart;
    this.lastHistoryRequestedFor = beforeMs;
    this.onNeedHistory(beforeMs);
  }
}

function nearestBy(cells, price) {
  let best = null;
  let bestDistance = Infinity;
  for (const cell of Array.isArray(cells) ? cells : []) {
    const distance = Math.abs(Number(cell.price) - price);
    if (distance < bestDistance) {
      best = cell;
      bestDistance = distance;
    }
  }
  return best;
}

function nearestFlow(cells, price) {
  return nearestBy(cells, price);
}
