// Dedicated canvas renderer for price-rotation Footprint bars.
// Every price row always shows raw Bid x Ask volumes; vertical zoom/pan is
// available when a bar's ladder is taller than the viewport.

import { formatCT, formatPriceValue, formatVolume } from './chart-core.js';
import {
  annotateImbalances,
  buildFootprintDisplayRows,
  computeFootprintStats,
  formatGridNumber,
  priceToTicks,
  profileScale,
} from './footprint-core.js';
import { annotateFootprintMbo, describeFootprintMbo } from './mbo-core.js';
import { describeStopRun, evaluatePivotStopRun } from './stop-run-core.js';

const COLORS = {
  bg: '#150a24',
  plotBg: 'rgba(19, 10, 34, 0.35)',
  grid: 'rgba(42, 22, 63, 0.75)',
  border: '#4a2352',
  text: '#c9a0ff',
  dim: '#7d6b98',
  bid: '#ff6b8a',
  ask: '#7ee787',
  weak: '#6fa8ff',
  amber: '#ffd400',
  violet: '#9d7bff',
  candleUp: '#7ee787',
  candleDown: '#ff6b8a',
  absorb: '#5fe1e8',
  exhaust: '#ff9f43',
  stopUpper: '#ff7b72',
  stopLower: '#79c0ff',
};

const AXIS_WIDTH = 78;
const LEFT_PAD = 12;
const MIN_BAR_WIDTH = 104;
const MAX_BAR_WIDTH = 560;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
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

export class FootprintChart {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onHover = options.onHover ?? null;
    this.bars = [];
    this.barBySeq = new Map();
    this.barIndexBySeq = new Map();
    this.instrument = null;
    this.settings = null;
    this.status = null;
    this.mboIndex = null;
    this.barOffsetFromEnd = 0;
    this.barWidth = null;
    this.priceTopRow = null;
    this.zoomPx = null;
    this.layout = null;
    this.hover = null;
    this.dragging = null;
    this.pointerInside = false;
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

  setData({ bars, instrument, settings, status, preserveView = false, mboIndex }) {
    this.instrument = instrument ?? this.instrument;
    this.settings = settings ?? this.settings;
    this.status = status ?? this.status;
    if (mboIndex !== undefined) this.mboIndex = mboIndex;
    this.bars = Array.isArray(bars) ? [...bars].sort((a, b) => a.seq - b.seq) : [];
    for (const bar of this.bars) delete bar._fp;
    this.barBySeq = new Map(this.bars.map((bar) => [bar.seq, bar]));
    this.barIndexBySeq = new Map(this.bars.map((bar, index) => [bar.seq, index]));
    if (!preserveView) this.barOffsetFromEnd = 0;
    this.clampView();
    this.render();
  }

  /** Update the MBO activity index and repaint MBO absorption/exhaustion overlays. */
  setMboActivity(index) {
    this.mboIndex = index ?? null;
    for (const bar of this.bars) delete bar._fp;
    this.render();
  }

  upsertBars(bars) {
    const touchedSeqs = new Set();
    for (const bar of Array.isArray(bars) ? bars : []) {
      touchedSeqs.add(bar.seq);
      const existing = this.barBySeq.get(bar.seq);
      if (existing) {
        const { _fp, ...rest } = existing;
        void _fp;
        Object.assign(existing, rest);
        Object.assign(existing, bar);
        delete existing._fp;
      } else {
        delete bar._fp;
        this.bars.push(bar);
        this.barBySeq.set(bar.seq, bar);
      }
    }
    this.bars.sort((a, b) => a.seq - b.seq);
    this.barBySeq = new Map(this.bars.map((bar) => [bar.seq, bar]));
    this.barIndexBySeq = new Map(this.bars.map((bar, index) => [bar.seq, index]));
    this.invalidatePreparedAround(touchedSeqs);
    this.clampView();
    this.render();
  }

  /** Remove bars that were merged back into a preceding bar (failed pivots). */
  removeBars(seqs) {
    const removed = new Set((Array.isArray(seqs) ? seqs : []).map((seq) => Number(seq)));
    if (removed.size === 0) return;
    const affected = new Set();
    for (const seq of removed) {
      const index = this.barIndexBySeq.get(seq);
      if (Number.isInteger(index) && index > 0) affected.add(this.bars[index - 1].seq);
    }
    const before = this.bars.length;
    this.bars = this.bars.filter((bar) => !removed.has(bar.seq));
    if (this.bars.length === before) return;
    this.barBySeq = new Map(this.bars.map((bar) => [bar.seq, bar]));
    this.barIndexBySeq = new Map(this.bars.map((bar, index) => [bar.seq, index]));
    this.invalidatePreparedAround(affected);
    this.clampView();
    this.render();
  }

  /** Invalidate cached prepared rows for changed bars and their stop-run dependents. */
  invalidatePreparedAround(seqs) {
    if (!seqs || seqs.size === 0) return;
    const lookback = clamp(Number(this.settings?.footprint?.stopLookbackBars ?? 3), 1, 50);
    for (const seq of seqs) {
      const index = this.barIndexBySeq.get(seq);
      if (!Number.isInteger(index)) continue;
      const from = Math.max(0, index - 1);
      const to = Math.min(this.bars.length - 1, index + lookback);
      for (let i = from; i <= to; i += 1) delete this.bars[i]._fp;
    }
  }

  setStatus(status) {
    this.status = status;
  }

  resetView() {
    this.barOffsetFromEnd = 0;
    this.barWidth = null;
    this.priceTopRow = null;
    this.zoomPx = null;
    this.render();
  }

  baseSlotWidth() {
    let maxChars = 7;
    for (const bar of this.bars) {
      for (const cell of bar.cells || []) {
        const len =
          formatGridNumber(cell.bidVolume).length + 3 + formatGridNumber(cell.askVolume).length;
        if (len > maxChars) maxChars = len;
      }
    }
    const estimated = maxChars * 7.2 + 34;
    return clamp(Math.round(estimated), MIN_BAR_WIDTH, 230);
  }

  effectiveSlotWidth() {
    const base = this.baseSlotWidth();
    if (!Number.isFinite(this.barWidth)) return base;
    return clamp(this.barWidth, base, MAX_BAR_WIDTH);
  }

  geometryForWidth(cssWidth) {
    const settings = this.settings?.footprint ?? {};
    const slotWidth = this.effectiveSlotWidth();
    const plotLeft = LEFT_PAD;
    const plotRight = Math.max(plotLeft + 20, cssWidth - AXIS_WIDTH);
    const plotWidth = Math.max(20, plotRight - plotLeft);
    const rightMarginBars = clamp(Number(settings.rightMarginBars ?? 2), 0, 8);
    const rightMarginPx = clamp(rightMarginBars * slotWidth, 0, plotWidth * 0.45);
    const barAreaRight = Math.max(plotLeft + slotWidth, plotRight - rightMarginPx);
    const visibleCount = Math.max(1, Math.floor((barAreaRight - plotLeft) / slotWidth));
    return {
      slotWidth,
      baseSlotWidth: this.baseSlotWidth(),
      plotLeft,
      plotRight,
      plotWidth,
      rightMarginPx,
      barAreaRight,
      visibleCount,
    };
  }

  clampView() {
    const width = this.canvas.clientWidth || 0;
    if (!width) return;
    const geometry = this.geometryForWidth(width);
    const maxOffset = Math.max(0, this.bars.length - geometry.visibleCount);
    this.barOffsetFromEnd = clamp(Math.round(this.barOffsetFromEnd), 0, maxOffset);
  }

  tickSize() {
    const tick = Number(this.instrument?.tickSize);
    return Number.isFinite(tick) && tick > 0 ? tick : 0.25;
  }

  precision() {
    const p = this.instrument?.pricePrecision;
    return Number.isInteger(p) ? p : 2;
  }

  prepareBar(bar) {
    const tickSize = this.tickSize();
    const fpSettings = this.settings?.footprint ?? {};
    const group = fpSettings.ticksPerRow ?? 1;
    const displayRows = buildFootprintDisplayRows(bar, tickSize, group);
    const withMbo =
      fpSettings.showMboOverlay !== false && this.mboIndex
        ? annotateFootprintMbo(displayRows, {
            bar,
            index: this.mboIndex,
            tickSize,
            ticksPerRow: group,
            minVolume: fpSettings.mboMinVolume ?? 10,
          })
        : displayRows.map((row) => ({ ...row, mbo: null }));
    const annotated = annotateImbalances(withMbo, {
      imbalancePercent: fpSettings.imbalancePercent ?? 175,
      weakSideMin: fpSettings.weakSideMin ?? 25,
    });
    const stats = computeFootprintStats(annotated);
    const maxRowVolume = Math.max(1, stats.maxRowVolume || 1);
    let mboSignalCount = 0;
    let mboMaxBadges = 0;
    let upperMboExhaustion = false;
    let lowerMboExhaustion = false;
    for (const row of annotated) {
      if (!row.mbo) continue;
      if (row.mbo.buyerExhaustion) upperMboExhaustion = true;
      if (row.mbo.sellerExhaustion) lowerMboExhaustion = true;
      const count = (row.mbo.absorption ? 1 : 0) + (row.mbo.exhaustion ? 1 : 0);
      if (count > 0) {
        mboSignalCount += 1;
        mboMaxBadges = Math.max(mboMaxBadges, Math.min(2, count));
      }
    }
    let stopRun = null;
    if (fpSettings.showStopRuns !== false) {
      const index = this.barIndexBySeq.get(bar.seq);
      if (Number.isInteger(index) && index < this.bars.length - 1) {
        const nextBar = this.bars[index + 1];
        const lookback = clamp(Number(fpSettings.stopLookbackBars ?? 3), 1, 50);
        const priorBarsBeforePivot = this.bars.slice(
          Math.max(0, index - lookback),
          index,
        );
        stopRun = evaluatePivotStopRun(bar, nextBar, priorBarsBeforePivot, {
          tickSize,
          proximityTicks: fpSettings.stopProximityTicks ?? fpSettings.rotationTicks ?? 4,
          minContracts: fpSettings.stopMinContracts ?? 10,
          rejectedOnly: fpSettings.stopRejectedOnly === true,
          upperMboExhaustion,
          lowerMboExhaustion,
        });
      }
    }
    bar._fp = {
      displayRows: annotated,
      stats,
      maxRowVolume,
      mboSignalCount,
      mboMaxBadges,
      upperMboExhaustion,
      lowerMboExhaustion,
      stopRun,
    };
    return bar._fp;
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

    const settings = this.settings?.footprint ?? {};
    const tickSize = this.tickSize();
    const precision = this.precision();
    const group = Math.max(1, Math.floor(settings.ticksPerRow ?? 1));
    const bottomAxis = 46;
    const topPad = settings.showBarTitle === false ? 8 : 38;
    const geometry = this.geometryForWidth(cssWidth);
    const { slotWidth, plotLeft, plotRight, plotWidth, rightMarginPx, visibleCount } = geometry;
    const plotTop = topPad;
    const plotBottom = cssHeight - bottomAxis;
    const plotHeight = Math.max(40, plotBottom - plotTop);
    if (plotRight <= plotLeft + 10 || plotBottom <= plotTop + 10) return;

    this.barOffsetFromEnd = clamp(this.barOffsetFromEnd, 0, Math.max(0, this.bars.length - visibleCount));
    const endIndex = this.bars.length - this.barOffsetFromEnd;
    const startIndex = Math.max(0, endIndex - visibleCount);
    const visibleBars = this.bars.slice(startIndex, Math.max(startIndex, endIndex));

    let minRow = null;
    let maxRow = null;
    let chartMaxVolume = 1;
    let visibleMaxVolume = 1;
    // Prepare the preceding boundary bar first so the first visible bar can
    // read its MBO exhaustion flags for rotation-confirmed stop estimates.
    if (startIndex > 0 && this.bars[startIndex - 1]) {
      this.prepareBar(this.bars[startIndex - 1]);
    }
    for (const bar of visibleBars) {
      const prepared = this.prepareBar(bar);
      for (const row of prepared.displayRows) {
        if (row.totalVolume > chartMaxVolume) chartMaxVolume = row.totalVolume;
        if (row.totalVolume > visibleMaxVolume) visibleMaxVolume = row.totalVolume;
        if (minRow === null || row.rowIndex < minRow) minRow = row.rowIndex;
        if (maxRow === null || row.rowIndex > maxRow) maxRow = row.rowIndex;
      }
    }

    // Chart-wide scale needs max volume over all loaded bars.
    if (settings.scaling === 'chart') {
      for (const bar of this.bars) {
        const prepared = bar._fp ?? this.prepareBar(bar);
        if (prepared.maxRowVolume > chartMaxVolume) chartMaxVolume = prepared.maxRowVolume;
      }
    }

    if (minRow === null || maxRow === null) {
      this.layout = null;
      ctx.fillStyle = COLORS.text;
      ctx.font = '12px ui-monospace, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(this.status?.state === 'loading' ? 'Loading footprint rotation bars…' : 'No footprint bars yet', cssWidth / 2, cssHeight / 2);
      return;
    }

    const rowCount = maxRow - minRow + 1;
    const minRowHeight = 14;
    const maxRowHeight = 140;
    const fitPx = plotHeight / rowCount;
    let pxPerRow;
    let topRow = maxRow;
    let overflow = false;
    const savedZoom = Number.isFinite(this.zoomPx) ? this.zoomPx : null;
    if (savedZoom === null) {
      if (fitPx >= minRowHeight) {
        pxPerRow = Math.min(60, fitPx);
        overflow = false;
      } else {
        pxPerRow = minRowHeight;
        overflow = rowCount * pxPerRow > plotHeight + 0.5;
      }
    } else {
      pxPerRow = clamp(savedZoom, minRowHeight, maxRowHeight);
      overflow = rowCount * pxPerRow > plotHeight + 0.5;
    }
    if (overflow) {
      const visibleRows = Math.max(1, Math.floor(plotHeight / pxPerRow));
      if (this.priceTopRow === null) {
        const lastBar = visibleBars[visibleBars.length - 1];
        const closeRow = Math.floor(priceToTicks(lastBar.close, tickSize) / group);
        topRow = clamp(closeRow + Math.floor(visibleRows / 2), minRow + visibleRows - 1, maxRow);
      } else {
        topRow = clamp(Math.round(this.priceTopRow), minRow + visibleRows - 1, maxRow);
      }
      this.priceTopRow = topRow;
    } else {
      topRow = maxRow;
      this.priceTopRow = null;
    }
    const gridHeight = rowCount * pxPerRow;
    const gridTop = overflow ? plotTop : plotTop + Math.max(0, (plotHeight - gridHeight) / 2);
    const tickPx = pxPerRow / group;
    const topBoundaryTick = (topRow + 1) * group;
    const yForTick = (tick) => gridTop + (topBoundaryTick - (tick + 0.5)) * tickPx;
    const rowY = (rowIndex) => yForTick(rowIndex * group + (group - 1) / 2);
    const visibleMinRow = overflow ? topRow - Math.floor(plotHeight / pxPerRow) : minRow;

    this.layout = {
      cssWidth,
      cssHeight,
      plotLeft,
      plotRight,
      plotTop,
      plotBottom,
      plotWidth,
      plotHeight,
      slotWidth,
      baseSlotWidth: geometry.baseSlotWidth,
      rightMarginPx,
      barAreaRight: geometry.barAreaRight,
      visibleCount,
      startIndex,
      endIndex,
      visibleBars,
      minRow,
      maxRow,
      topRow,
      gridTop,
      pxPerRow,
      group,
      tickSize,
      precision,
      overflow,
      visibleMinRow,
      rowY,
      yForTick,
    };

    ctx.save();
    ctx.beginPath();
    ctx.rect(plotLeft, plotTop, plotWidth, plotHeight);
    ctx.clip();

    // Horizontal row grid + price ladder backgrounds.
    for (let rowIndex = maxRow; rowIndex >= Math.max(minRow, visibleMinRow); rowIndex -= 1) {
      const y = rowY(rowIndex);
      if (y < plotTop - pxPerRow || y > plotBottom + pxPerRow) continue;
      const top = y - pxPerRow / 2;
      if (rowIndex % 2 === 0) {
        ctx.fillStyle = 'rgba(255,255,255,0.012)';
        ctx.fillRect(plotLeft, top, plotWidth, pxPerRow);
      }
    }

    const scaleBasis = settings.scaling ?? 'bar';
    let visibleSignalCount = 0;
    let visibleStopCount = 0;

    for (let slot = 0; slot < visibleBars.length; slot += 1) {
      const bar = visibleBars[slot];
      const prepared = bar._fp ?? this.prepareBar(bar);
      const { displayRows } = prepared;
      if (prepared.stopRun) visibleStopCount += 1;
      const slotLeft = plotLeft + slot * slotWidth;
      const overlayEnabled = settings.showMboOverlay !== false;
      const maxBadges = overlayEnabled ? Math.min(2, Number(prepared.mboMaxBadges) || 0) : 0;
      const stackedBadges = maxBadges > 1 && pxPerRow >= 24;
      const useBadgeCodes = maxBadges > 0 && slotWidth >= 124 && pxPerRow >= 16;
      const badgeHeight = stackedBadges
        ? clamp((pxPerRow - 4) / 2, 10, 16)
        : clamp(pxPerRow * 0.65, 12, 18);
      const badgeWidth = useBadgeCodes ? 30 : badgeHeight;
      const badgeFont = useBadgeCodes
        ? clamp(badgeHeight * 0.62, 8, 10)
        : clamp(badgeHeight * 0.72, 9, 12);
      const mboGutter = maxBadges > 0 ? badgeWidth + 10 : 0;
      const contentLeft = slotLeft + 3 + mboGutter;
      const contentRight = slotLeft + slotWidth - 12;
      const columnWidth = Math.max(20, contentRight - contentLeft);
      const halfWidth = Math.max(8, (columnWidth - 6) / 2);
      const barCenter = (contentLeft + contentRight) / 2;
      const maxVol =
        scaleBasis === 'visible'
          ? visibleMaxVolume
          : scaleBasis === 'chart'
            ? chartMaxVolume
            : prepared.maxRowVolume;
      const contrast = settings.contrast ?? 'linear';
      const profileColor = settings.profileColor ?? 'bidAsk';
      const textColorMode = settings.textColor ?? 'bidAsk';

      ctx.save();
      ctx.beginPath();
      ctx.rect(slotLeft + 1, 0, slotWidth - 2, plotBottom);
      ctx.clip();

      // Session separator.
      const prevBar = slot > 0 ? visibleBars[slot - 1] : this.bars[startIndex - 1];
      if (!prevBar || prevBar.sessionKey !== bar.sessionKey) {
        ctx.strokeStyle = 'rgba(201, 160, 255, 0.35)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(Math.round(slotLeft) + 0.5, plotTop);
        ctx.lineTo(Math.round(slotLeft) + 0.5, plotBottom);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      for (const row of displayRows) {
        if (overflow && row.rowIndex > topRow) continue;
        const yCenter = rowY(row.rowIndex);
        if (yCenter < plotTop - pxPerRow || yCenter > plotBottom + pxPerRow) continue;
        const rowTop = yCenter - pxPerRow / 2;
        const rowHeight = pxPerRow;

        // Cell background / bid-ask profile.
        if (settings.showProfile !== false) {
          const bidScale = profileScale(row.bidVolume, maxVol, contrast);
          const askScale = profileScale(row.askVolume, maxVol, contrast);
          const totalScale = profileScale(row.totalVolume, maxVol, contrast);
          if (profileColor === 'bidAsk') {
            if (bidScale > 0) {
              ctx.fillStyle = `rgba(255, 107, 138, ${0.14 + 0.34 * bidScale})`;
              ctx.fillRect(barCenter - bidScale * halfWidth, rowTop + 0.5, bidScale * halfWidth, rowHeight - 1);
            }
            if (askScale > 0) {
              ctx.fillStyle = `rgba(126, 231, 135, ${0.14 + 0.34 * askScale})`;
              ctx.fillRect(barCenter, rowTop + 0.5, askScale * halfWidth, rowHeight - 1);
            }
          } else if (profileColor === 'strongSide') {
            const strongAsk = row.askVolume >= row.bidVolume;
            const scale = strongAsk ? askScale : bidScale;
            if (scale > 0) {
              ctx.fillStyle = strongAsk
                ? `rgba(126, 231, 135, ${0.18 + 0.38 * scale})`
                : `rgba(255, 107, 138, ${0.18 + 0.38 * scale})`;
              const width = scale * halfWidth * 2;
              ctx.fillRect(barCenter - width / 2, rowTop + 0.5, width, rowHeight - 1);
            }
          } else if (profileColor === 'imbalance') {
            if (row.askImbalance) {
              ctx.fillStyle = 'rgba(126, 231, 135, 0.48)';
              ctx.fillRect(barCenter - halfWidth, rowTop + 0.5, halfWidth * 2, rowHeight - 1);
            } else if (row.bidImbalance) {
              ctx.fillStyle = 'rgba(255, 107, 138, 0.48)';
              ctx.fillRect(barCenter - halfWidth, rowTop + 0.5, halfWidth * 2, rowHeight - 1);
            } else if (row.weakBid || row.weakAsk) {
              ctx.fillStyle = 'rgba(111, 168, 255, 0.18)';
              ctx.fillRect(barCenter - halfWidth, rowTop + 0.5, halfWidth * 2, rowHeight - 1);
            }
          } else if (profileColor === 'volume') {
            if (totalScale > 0) {
              ctx.fillStyle = `rgba(157, 123, 255, ${0.1 + 0.34 * totalScale})`;
              const width = totalScale * halfWidth * 2;
              ctx.fillRect(barCenter - width / 2, rowTop + 0.5, width, rowHeight - 1);
            }
          }
        }

        // MBO absorption / exhaustion row markers.
        if (settings.showMboOverlay !== false && row.mbo) {
          const mbo = row.mbo;
          if (mbo.absorption || mbo.exhaustion) visibleSignalCount += 1;
          const absorbScore = clamp(Number(mbo.absorptionScore) || 0, 0, 1);
          const exhaustScore = clamp(Number(mbo.exhaustionScore) || 0, 0, 1);
          if (mbo.absorption) {
            ctx.fillStyle = `rgba(95, 225, 232, ${0.07 + 0.10 * absorbScore})`;
            ctx.fillRect(slotLeft + 2, rowTop + 0.5, slotWidth - 4, rowHeight - 1);
            ctx.fillStyle = COLORS.absorb;
            ctx.fillRect(slotLeft + 2, rowTop + 1, 3, Math.max(1, rowHeight - 2));
          }
          if (mbo.exhaustion) {
            ctx.fillStyle = `rgba(255, 159, 67, ${0.07 + 0.11 * exhaustScore})`;
            ctx.fillRect(slotLeft + 2, rowTop + 0.5, slotWidth - 4, rowHeight - 1);
            ctx.fillStyle = COLORS.exhaust;
            ctx.fillRect(slotLeft + 5, rowTop + 1, 2, Math.max(1, rowHeight - 2));
          }
        }

        // Row separator.
        ctx.strokeStyle = 'rgba(74, 35, 82, 0.45)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(slotLeft + 2, Math.round(rowTop) + 0.5);
        ctx.lineTo(slotLeft + slotWidth - 2, Math.round(rowTop) + 0.5);
        ctx.stroke();

        // POC outline.
        if (settings.highlightPoc !== false && prepared.stats.pocRowIndex === row.rowIndex) {
          ctx.strokeStyle = 'rgba(255, 212, 0, 0.9)';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(slotLeft + 3.5, rowTop + 1.5, slotWidth - 21, rowHeight - 3);
          ctx.fillStyle = COLORS.amber;
          ctx.beginPath();
          ctx.moveTo(slotLeft + slotWidth - 15, yCenter - 3.5);
          ctx.lineTo(slotLeft + slotWidth - 15, yCenter + 3.5);
          ctx.lineTo(slotLeft + slotWidth - 10, yCenter);
          ctx.closePath();
          ctx.fill();
        }

        // High-contrast MBO signal badges at the left edge of the row.
        if (settings.showMboOverlay !== false && row.mbo && maxBadges > 0) {
          const mbo = row.mbo;
          const badges = [];
          if (mbo.absorption) badges.push({ code: useBadgeCodes ? 'ABS' : 'A', color: COLORS.absorb });
          if (mbo.exhaustion) badges.push({ code: useBadgeCodes ? 'EXH' : 'X', color: COLORS.exhaust });
          const shown = stackedBadges ? badges.slice(0, 2) : badges.slice(0, 1);
          if (shown.length > 0) {
            const gap = 2;
            const totalHeight = shown.length * badgeHeight + (shown.length - 1) * gap;
            let badgeY = yCenter - totalHeight / 2;
            const badgeX = slotLeft + 4;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.font = `800 ${badgeFont}px ui-monospace, Consolas, monospace`;
            for (const badge of shown) {
              ctx.fillStyle = badge.color;
              fillRoundedRect(ctx, badgeX, badgeY, badgeWidth, badgeHeight, Math.min(4, badgeHeight / 3));
              ctx.strokeStyle = 'rgba(18, 10, 30, 0.55)';
              ctx.lineWidth = 1;
              ctx.stroke();
              ctx.fillStyle = '#140b20';
              ctx.fillText(badge.code, badgeX + badgeWidth / 2, badgeY + badgeHeight / 2 + 0.5);
              badgeY += badgeHeight + gap;
            }
          }
        }

        // Bid x Ask text — always rendered for every price row.
        const textFont = (size) =>
          `${size}px ui-monospace, Consolas, "Cascadia Mono", monospace`;
        const bidText = formatGridNumber(row.bidVolume);
        const askText = formatGridNumber(row.askVolume);
        const neutralSuffix = row.neutralVolume > 0 ? ` +${formatGridNumber(row.neutralVolume)}?` : '';
        const xText = ' x ';
        let fontSize = clamp(pxPerRow * 0.62, 7, settings.maxFontSize ?? 12);
        ctx.font = textFont(fontSize);
        ctx.textBaseline = 'middle';
        const measureParts = () => ({
          bidWidth: ctx.measureText(bidText).width,
          xWidth: ctx.measureText(xText).width,
          askWidth: ctx.measureText(askText).width,
          suffixWidth: neutralSuffix ? ctx.measureText(neutralSuffix).width : 0,
        });
        let parts = measureParts();
        let totalWidth = parts.bidWidth + parts.xWidth + parts.askWidth + parts.suffixWidth;
        const availableTextWidth = Math.max(18, columnWidth - 2);
        if (totalWidth > availableTextWidth && fontSize > 7) {
          fontSize = Math.max(7, (fontSize * availableTextWidth) / totalWidth);
          ctx.font = textFont(fontSize);
          parts = measureParts();
          totalWidth = parts.bidWidth + parts.xWidth + parts.askWidth + parts.suffixWidth;
        }
        const { bidWidth, xWidth, askWidth, suffixWidth } = parts;
        let startX = barCenter - totalWidth / 2;
        const dimEmpty = row.totalVolume <= 0;
        let bidColor = COLORS.bid;
        let askColor = COLORS.ask;
        let xColor = COLORS.dim;
        let strongBid = row.bidVolume > row.askVolume;
        let strongAsk = row.askVolume > row.bidVolume;
        if (textColorMode === 'mono') {
          bidColor = '#d6cee4';
          askColor = '#d6cee4';
          xColor = COLORS.dim;
        } else if (textColorMode === 'strongSide') {
          if (strongAsk) bidColor = COLORS.dim;
          else if (strongBid) askColor = COLORS.dim;
        } else if (textColorMode === 'imbalance') {
          bidColor = row.bidImbalance ? COLORS.bid : row.weakBid ? COLORS.weak : COLORS.dim;
          askColor = row.askImbalance ? COLORS.ask : row.weakAsk ? COLORS.weak : COLORS.dim;
          if (!row.bidImbalance && !row.weakBid && !row.askImbalance && !row.weakAsk) {
            bidColor = strongBid ? COLORS.bid : COLORS.dim;
            askColor = strongAsk ? COLORS.ask : COLORS.dim;
          }
        }
        if (dimEmpty) {
          bidColor = 'rgba(125, 107, 152, 0.55)';
          askColor = 'rgba(125, 107, 152, 0.55)';
        }
        ctx.textAlign = 'left';
        ctx.fillStyle = bidColor;
        ctx.fillText(bidText, startX, yCenter);
        startX += bidWidth;
        ctx.fillStyle = xColor;
        ctx.fillText(xText, startX, yCenter);
        startX += xWidth;
        ctx.fillStyle = askColor;
        ctx.fillText(askText, startX, yCenter);
        startX += askWidth;
        if (neutralSuffix) {
          ctx.fillStyle = '#f5a623';
          ctx.fillText(neutralSuffix, startX, yCenter);
        }
      }

      // Narrow candle on the right edge of the slot.
      if (settings.showCandle !== false) {
        const candleX = slotLeft + slotWidth - 8.5;
        const yHigh = yForTick(priceToTicks(bar.high, tickSize));
        const yLow = yForTick(priceToTicks(bar.low, tickSize));
        const yOpen = yForTick(priceToTicks(bar.open, tickSize));
        const yClose = yForTick(priceToTicks(bar.close, tickSize));
        const up = bar.close >= bar.open;
        const color = up ? COLORS.candleUp : COLORS.candleDown;
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(candleX, yHigh);
        ctx.lineTo(candleX, yLow);
        ctx.stroke();
        const bodyTop = Math.min(yOpen, yClose);
        const bodyHeight = Math.max(1.5, Math.abs(yClose - yOpen));
        ctx.fillRect(candleX - 2.5, bodyTop, 5, bodyHeight);
      }

      // Bar title / statistics.
      if (settings.showBarTitle !== false) {
        const stats = prepared.stats;
        const deltaText = `${stats.delta >= 0 ? '+' : ''}${formatVolume(stats.delta)}`;
        ctx.font = '10px ui-monospace, Consolas, monospace';
        ctx.textBaseline = 'alphabetic';
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(201, 160, 255, 0.78)';
        const arrow = bar.direction === 'up' ? '▲' : bar.direction === 'down' ? '▼' : '•';
        const head = `${arrow} ${formatCT(bar.startTimeMs / 1000, false)}–${formatCT(bar.endTimeMs / 1000, true)}`;
        ctx.fillText(head, slotLeft + 5, 12);
        ctx.fillStyle = COLORS.dim;
        ctx.fillText(`V ${formatVolume(stats.volume)}  Δ ${deltaText} (${stats.deltaPct.toFixed(1)}%)`, slotLeft + 5, 25);
      }

      ctx.restore();
    }

    // Estimated stop-run pills anchored above bar highs / below bar lows.
    if (settings.showStopRuns !== false && visibleStopCount > 0) {
      const pillH = 16;
      ctx.font = '700 9px ui-monospace, Consolas, monospace';
      ctx.textBaseline = 'middle';
      for (let slot = 0; slot < visibleBars.length; slot += 1) {
        const bar = visibleBars[slot];
        const prepared = bar._fp ?? this.prepareBar(bar);
        const stopRun = prepared.stopRun;
        if (!stopRun) continue;
        const slotLeft = plotLeft + slot * slotWidth;
        const highRowIndex = Math.floor(priceToTicks(bar.high, tickSize) / group);
        const lowRowIndex = Math.floor(priceToTicks(bar.low, tickSize) / group);
        let upperY = null;
        let lowerY = null;
        if (stopRun.upper && (!overflow || highRowIndex <= topRow)) {
          const anchor = rowY(highRowIndex) - pxPerRow / 2;
          const y = clamp(anchor - pillH - 2, plotTop + 2, plotBottom - pillH - 2);
          upperY = y;
        }
        if (stopRun.lower && (!overflow || lowRowIndex >= visibleMinRow)) {
          const anchor = rowY(lowRowIndex) + pxPerRow / 2;
          lowerY = clamp(anchor + 2, plotTop + 2, plotBottom - pillH - 2);
        }
        if (upperY !== null && lowerY !== null && lowerY < upperY + pillH + 2) {
          lowerY = Math.min(plotBottom - pillH - 2, upperY + pillH + 2);
          if (lowerY < upperY + pillH + 2) upperY = Math.max(plotTop + 2, lowerY - pillH - 2);
        }
        const drawPill = (side, sideInfo, y) => {
          if (!sideInfo || y === null) return;
          const arrow = side === 'upper' ? '↑' : '↓';
          const color = side === 'upper' ? COLORS.stopUpper : COLORS.stopLower;
          const contracts = Math.max(0, Math.round(Number(sideInfo.contracts) || 0));
          const pivotPrice = Number.isFinite(Number(sideInfo.extremePrice))
            ? Number(sideInfo.extremePrice)
            : sideInfo.triggerPrice;
          const fullText = `STOP${arrow} ${formatGridNumber(contracts)} @ ${formatPriceValue(pivotPrice, precision)}`;
          let text = fullText;
          ctx.font = '700 9px ui-monospace, Consolas, monospace';
          let textWidth = ctx.measureText(text).width;
          const maxWidth = Math.max(40, slotWidth - 4);
          if (textWidth + 10 > maxWidth) {
            text = `STOP${arrow} ${formatGridNumber(contracts)}`;
            textWidth = ctx.measureText(text).width;
          }
          const pillW = Math.min(maxWidth, Math.max(28, textWidth + 10));
          const x = clamp(slotLeft + (slotWidth - pillW) / 2, plotLeft + 2, plotRight - pillW - 2);
          ctx.fillStyle = color;
          fillRoundedRect(ctx, x, y, pillW, pillH, 4);
          ctx.strokeStyle = 'rgba(18, 10, 30, 0.6)';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = '#140b20';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(text, x + pillW / 2, y + pillH / 2 + 0.5);
        };
        drawPill('upper', stopRun.upper, upperY);
        drawPill('lower', stopRun.lower, lowerY);
      }
    }

    // Hover crosshair inside plot.
    if (this.hover && this.pointerInside) {
      const slot = this.hover.slot;
      const slotLeft = plotLeft + slot * slotWidth;
      const y = this.hover.rowY;
      ctx.strokeStyle = 'rgba(255, 212, 0, 0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(slotLeft + 2.5, y - pxPerRow / 2 + 1.5, slotWidth - 4, pxPerRow - 3);
      ctx.setLineDash([]);
    }
    ctx.restore();

    // Price axis (right).
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(plotRight, 0, cssWidth - plotRight, cssHeight);
    ctx.strokeStyle = COLORS.border;
    ctx.beginPath();
    ctx.moveTo(plotRight + 0.5, 0);
    ctx.lineTo(plotRight + 0.5, cssHeight);
    ctx.stroke();
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = COLORS.text;
    for (let rowIndex = maxRow; rowIndex >= Math.max(minRow, visibleMinRow); rowIndex -= 1) {
      const y = rowY(rowIndex);
      if (y < plotTop - 1 || y > plotBottom + 1) continue;
      const price = rowIndex * group * tickSize;
      ctx.fillStyle = COLORS.dim;
      ctx.fillText(formatPriceValue(price, precision), plotRight + 7, y);
      ctx.strokeStyle = 'rgba(201,160,255,0.25)';
      ctx.beginPath();
      ctx.moveTo(plotRight, y);
      ctx.lineTo(plotRight + 4, y);
      ctx.stroke();
    }

    // Bottom bar labels / session labels.
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, plotBottom, cssWidth, cssHeight - plotBottom);
    ctx.strokeStyle = COLORS.border;
    ctx.beginPath();
    ctx.moveTo(0, plotBottom + 0.5);
    ctx.lineTo(plotRight + 0.5, plotBottom + 0.5);
    ctx.stroke();
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    for (let slot = 0; slot < visibleBars.length; slot += 1) {
      const bar = visibleBars[slot];
      const slotLeft = plotLeft + slot * slotWidth;
      ctx.fillStyle = COLORS.text;
      ctx.fillText(`#${bar.seq}`, slotLeft + 5, plotBottom + 4);
      ctx.fillStyle = COLORS.dim;
      ctx.fillText(`${formatCT(bar.startTimeMs / 1000, false)}`, slotLeft + 5, plotBottom + 16);
    }
    const showMboLegend = settings.showMboOverlay !== false && visibleSignalCount > 0;
    const showStopLegend = settings.showStopRuns !== false && visibleStopCount > 0;
    const overlayLegend = (showMboLegend || showStopLegend) && plotWidth > 300;
    if (overlayLegend) {
      const legendY = cssHeight - 11;
      let lx = 8;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.font = '700 9px ui-monospace, Consolas, monospace';
      ctx.fillStyle = COLORS.dim;
      const legendTitle = showMboLegend && showStopLegend ? 'MBO+STOP' : showStopLegend ? 'STOPS' : 'MBO';
      ctx.fillText(legendTitle, lx, legendY);
      lx += ctx.measureText(legendTitle).width + 6;
      const legendItems = [];
      if (showMboLegend) {
        legendItems.push(
          { code: 'A', color: COLORS.absorb, label: 'absorption' },
          { code: 'X', color: COLORS.exhaust, label: 'exhaustion' },
        );
      }
      if (showStopLegend) {
        legendItems.push(
          { code: '↑', color: COLORS.stopUpper, label: 'short stops' },
          { code: '↓', color: COLORS.stopLower, label: 'long stops' },
        );
      }
      for (const item of legendItems) {
        const box = 13;
        ctx.font = '9px ui-monospace, Consolas, monospace';
        const labelWidth = ctx.measureText(item.label).width;
        if (lx + box + 4 + labelWidth > plotRight - 4) break;
        ctx.fillStyle = item.color;
        fillRoundedRect(ctx, lx, legendY - box / 2, box, box, 3);
        ctx.strokeStyle = 'rgba(18, 10, 30, 0.55)';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.font = '800 9px ui-monospace, Consolas, monospace';
        ctx.fillStyle = '#140b20';
        ctx.textAlign = 'center';
        ctx.fillText(item.code, lx + box / 2, legendY + 0.5);
        lx += box + 4;
        ctx.textAlign = 'left';
        ctx.font = '9px ui-monospace, Consolas, monospace';
        ctx.fillStyle = COLORS.text;
        ctx.fillText(item.label, lx, legendY);
        lx += labelWidth + 10;
      }
    }
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.font = '9px ui-monospace, Consolas, monospace';
    ctx.fillStyle = COLORS.dim;
    const hints = 'Wheel zoom · Shift scroll · Ctrl price zoom · drag pan · dbl-click reset';
    const legendBoth = showMboLegend && showStopLegend;
    if (plotWidth > (overlayLegend ? (legendBoth ? 780 : 680) : 560)) {
      ctx.fillText(hints, plotRight - 6, cssHeight - 11);
    }
  }

  locateEvent(event) {
    const layout = this.layout;
    if (!layout) return null;
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (x < layout.plotLeft || x > layout.plotRight || y < layout.plotTop || y > layout.plotBottom) return null;
    const slot = Math.floor((x - layout.plotLeft) / layout.slotWidth);
    if (slot < 0 || slot >= layout.visibleBars.length) return null;
    const bar = layout.visibleBars[slot];
    const prepared = bar._fp ?? this.prepareBar(bar);
    let best = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const row of prepared.displayRows) {
      if (layout.overflow && row.rowIndex > layout.topRow) continue;
      const yRow = layout.rowY(row.rowIndex);
      if (yRow < layout.plotTop - layout.pxPerRow || yRow > layout.plotBottom + layout.pxPerRow) continue;
      const d = Math.abs(yRow - y);
      if (d < bestDist) {
        bestDist = d;
        best = row;
      }
    }
    if (!best || bestDist > layout.pxPerRow / 2 + 2) {
      return { slot, bar, prepared, row: null, x, y, rowY: y };
    }
    return { slot, bar, prepared, row: best, x, y, rowY: layout.rowY(best.rowIndex) };
  }

  emitHover(info) {
    if (!this.onHover) return;
    if (!info) {
      this.onHover(null);
      return;
    }
    const stats = info.prepared.stats;
    const row = info.row;
    const mboText = row && row.mbo ? `\n${describeFootprintMbo(row.mbo)}` : '';
    const stopText = info.prepared.stopRun
      ? `\n${describeStopRun(info.prepared.stopRun, {
          formatPrice: (value) => formatPriceValue(value, this.precision()),
        })}`
      : '';
    this.onHover({
      bar: info.bar,
      stats,
      row,
      text: row
        ? `#${info.bar.seq} ${info.bar.sessionKind === 'rth' ? 'RTH' : 'ON'} ${info.bar.sessionDate} · ${formatCT(info.bar.startTimeMs / 1000, true)}–${formatCT(info.bar.endTimeMs / 1000, true)} CT\n` +
          `Bar V ${formatVolume(stats.volume)} · Δ ${stats.delta >= 0 ? '+' : ''}${formatVolume(stats.delta)} (${stats.deltaPct.toFixed(1)}%) · POC ${stats.pocPrice !== null ? formatPriceValue(stats.pocPrice, this.precision()) : '—'}\n` +
          `Price ${formatPriceValue(row.priceLow, this.precision())}${row.priceHigh !== row.priceLow ? `–${formatPriceValue(row.priceHigh, this.precision())}` : ''} · Bid ${formatVolume(row.bidVolume)} x Ask ${formatVolume(row.askVolume)}${row.neutralVolume > 0 ? ` · neutral ${formatVolume(row.neutralVolume)}` : ''}\n` +
          `Row total ${formatVolume(row.totalVolume)} · Δ ${row.askVolume - row.bidVolume >= 0 ? '+' : ''}${formatVolume(row.askVolume - row.bidVolume)}${row.askImbalance ? ' · Ask imbalance' : ''}${row.bidImbalance ? ' · Bid imbalance' : ''}` +
          stopText +
          mboText
        : `#${info.bar.seq} ${formatCT(info.bar.startTimeMs / 1000, true)}–${formatCT(info.bar.endTimeMs / 1000, true)} CT · V ${formatVolume(stats.volume)} · Δ ${stats.delta >= 0 ? '+' : ''}${formatVolume(stats.delta)}` +
          stopText,
      source: this.bars.length ? info.bar.source : null,
    });
  }

  handlePointerDown(event) {
    if (event.button !== 0) return;
    const layout = this.layout;
    if (!layout) return;
    this.dragging = {
      startX: event.clientX,
      startY: event.clientY,
      barOffset: this.barOffsetFromEnd,
      priceTopRow: this.priceTopRow,
      pxPerRow: layout.pxPerRow,
      overflow: layout.overflow,
    };
    this.canvas.setPointerCapture?.(event.pointerId);
  }

  handlePointerMove(event) {
    if (this.dragging) {
      const dx = event.clientX - this.dragging.startX;
      const dy = event.clientY - this.dragging.startY;
      const layout = this.layout;
      if (layout) {
        if (Math.abs(dx) > 2) {
          const deltaBars = Math.round(dx / layout.slotWidth);
          this.barOffsetFromEnd = this.dragging.barOffset + deltaBars;
        }
        if (this.dragging.overflow && this.dragging.priceTopRow !== null && Math.abs(dy) > 2) {
          const deltaRows = Math.round(dy / this.dragging.pxPerRow);
          this.priceTopRow = this.dragging.priceTopRow + deltaRows;
        }
        this.clampView();
        this.render();
      }
      return;
    }
    this.pointerInside = true;
    const info = this.locateEvent(event);
    if (!info) {
      this.hover = null;
      this.emitHover(null);
      this.render();
      return;
    }
    this.hover = { slot: info.slot, rowY: info.rowY, barSeq: info.bar.seq, rowIndex: info.row?.rowIndex ?? null };
    this.emitHover(info);
    this.render();
  }

  handlePointerUp(event) {
    if (this.dragging) {
      this.dragging = null;
      try {
        this.canvas.releasePointerCapture?.(event.pointerId);
      } catch {
        // ignore
      }
    }
  }

  handlePointerLeave() {
    this.pointerInside = false;
    this.hover = null;
    this.dragging = null;
    this.emitHover(null);
    this.render();
  }

  handleWheel(event) {
    const layout = this.layout;
    if (!layout) return;
    event.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const pointerX = event.clientX - rect.left;
    const pointerY = event.clientY - rect.top;
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;

    // Ctrl+wheel (or Alt+wheel): vertical price zoom around the cursor row.
    if (event.ctrlKey || event.altKey) {
      const current = Number.isFinite(this.zoomPx) ? this.zoomPx : layout.pxPerRow;
      const next = clamp(current * factor, 14, 140);
      if (Math.abs(next - current) < 0.001) return;
      const rowFloat = clamp(
        layout.topRow + 0.5 - (pointerY - layout.gridTop) / layout.pxPerRow,
        layout.minRow,
        layout.maxRow,
      );
      this.zoomPx = next;
      const rowCount = layout.maxRow - layout.minRow + 1;
      if (rowCount * next > layout.plotHeight + 0.5) {
        const desiredTop = rowFloat + (pointerY - layout.plotTop) / next - 0.5;
        this.priceTopRow = Math.round(desiredTop);
      } else {
        this.priceTopRow = null;
      }
      this.render();
      return;
    }

    // Shift+wheel: horizontal scroll/pan.
    if (event.shiftKey) {
      const step = event.deltaMode === 1 ? 1 : Math.max(1, Math.round(Math.abs(event.deltaY || event.deltaX) / 40));
      const direction = event.deltaY > 0 || event.deltaX > 0 ? 1 : -1;
      this.barOffsetFromEnd += direction * step;
      this.clampView();
      this.render();
      return;
    }

    // Plain wheel: horizontal zoom around the cursor. When following the
    // latest bar, stay anchored to the right edge.
    const oldSlot = layout.slotWidth;
    const nextSlot = clamp(oldSlot * factor, layout.baseSlotWidth, MAX_BAR_WIDTH);
    if (Math.abs(nextSlot - oldSlot) < 0.01) return;
    const followingLatest = this.barOffsetFromEnd <= 0;
    const cursorBar = layout.startIndex + clamp((pointerX - layout.plotLeft) / oldSlot, 0, layout.visibleBars.length);
    this.barWidth = nextSlot;
    if (!followingLatest) {
      const geometry = this.geometryForWidth(layout.cssWidth);
      const newStart = cursorBar - (pointerX - layout.plotLeft) / geometry.slotWidth;
      const newEnd = newStart + geometry.visibleCount;
      this.barOffsetFromEnd = this.bars.length - newEnd;
    }
    this.clampView();
    this.render();
  }
}
