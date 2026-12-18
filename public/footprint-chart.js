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
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export class FootprintChart {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onHover = options.onHover ?? null;
    this.bars = [];
    this.barBySeq = new Map();
    this.instrument = null;
    this.settings = null;
    this.status = null;
    this.barOffsetFromEnd = 0;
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

  setData({ bars, instrument, settings, status, preserveView = false }) {
    this.instrument = instrument ?? this.instrument;
    this.settings = settings ?? this.settings;
    this.status = status ?? this.status;
    this.bars = Array.isArray(bars) ? [...bars].sort((a, b) => a.seq - b.seq) : [];
    this.barBySeq = new Map(this.bars.map((bar) => [bar.seq, bar]));
    if (!preserveView) this.barOffsetFromEnd = 0;
    this.clampView();
    this.render();
  }

  upsertBars(bars) {
    for (const bar of Array.isArray(bars) ? bars : []) {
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
    this.clampView();
    this.render();
  }

  setStatus(status) {
    this.status = status;
  }

  resetView() {
    this.barOffsetFromEnd = 0;
    this.priceTopRow = null;
    this.zoomPx = null;
    this.render();
  }

  clampView() {
    const width = this.canvas.clientWidth || 0;
    const plotWidth = Math.max(1, width - 8 - 66);
    const slotWidth = this.computeSlotWidth();
    const visible = Math.max(1, Math.floor(plotWidth / slotWidth));
    const maxOffset = Math.max(0, this.bars.length - visible);
    this.barOffsetFromEnd = clamp(Math.round(this.barOffsetFromEnd), 0, maxOffset);
  }

  computeSlotWidth() {
    let maxChars = 7;
    for (const bar of this.bars) {
      for (const cell of bar.cells || []) {
        const len =
          formatGridNumber(cell.bidVolume).length + 3 + formatGridNumber(cell.askVolume).length;
        if (len > maxChars) maxChars = len;
      }
    }
    const estimated = maxChars * 7.2 + 34;
    return clamp(Math.round(estimated), 108, 230);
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
    const group = this.settings?.footprint?.ticksPerRow ?? 1;
    const displayRows = buildFootprintDisplayRows(bar, tickSize, group);
    const annotated = annotateImbalances(displayRows, {
      imbalancePercent: this.settings?.footprint?.imbalancePercent ?? 175,
      weakSideMin: this.settings?.footprint?.weakSideMin ?? 25,
    });
    const stats = computeFootprintStats(annotated);
    const maxRowVolume = Math.max(1, stats.maxRowVolume || 1);
    bar._fp = { displayRows: annotated, stats, maxRowVolume };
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
    const axisWidth = 66;
    const leftPad = 8;
    const bottomAxis = 34;
    const topPad = settings.showBarTitle === false ? 8 : 38;
    const plotLeft = leftPad;
    const plotRight = cssWidth - axisWidth;
    const plotTop = topPad;
    const plotBottom = cssHeight - bottomAxis;
    const plotWidth = Math.max(20, plotRight - plotLeft);
    const plotHeight = Math.max(40, plotBottom - plotTop);
    if (plotRight <= plotLeft + 10 || plotBottom <= plotTop + 10) return;

    const slotWidth = this.computeSlotWidth();
    const visibleCount = Math.max(1, Math.floor(plotWidth / slotWidth));
    this.barOffsetFromEnd = clamp(this.barOffsetFromEnd, 0, Math.max(0, this.bars.length - visibleCount));
    const endIndex = this.bars.length - this.barOffsetFromEnd;
    const startIndex = Math.max(0, endIndex - visibleCount);
    const visibleBars = this.bars.slice(startIndex, Math.max(startIndex, endIndex));

    let minRow = null;
    let maxRow = null;
    let chartMaxVolume = 1;
    let visibleMaxVolume = 1;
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
    const fitPx = plotHeight / rowCount;
    let pxPerRow;
    let topRow;
    let overflow = false;
    const savedZoom = Number.isFinite(this.zoomPx) ? this.zoomPx : null;
    if (savedZoom === null && fitPx >= minRowHeight) {
      pxPerRow = Math.min(60, fitPx);
      topRow = maxRow;
      overflow = false;
    } else {
      pxPerRow = savedZoom !== null ? clamp(savedZoom, minRowHeight, 80) : minRowHeight;
      const visibleRows = Math.max(1, Math.floor(plotHeight / pxPerRow));
      overflow = rowCount * pxPerRow > plotHeight + 0.5;
      if (!overflow) {
        topRow = maxRow;
        pxPerRow = Math.min(60, plotHeight / rowCount);
        overflow = false;
      } else {
        if (this.priceTopRow === null) {
          const lastBar = visibleBars[visibleBars.length - 1];
          const closeRow = Math.floor(priceToTicks(lastBar.close, tickSize) / group);
          topRow = clamp(closeRow + Math.floor(visibleRows / 2), minRow + visibleRows - 1, maxRow);
        } else {
          topRow = clamp(this.priceTopRow, minRow + visibleRows - 1, maxRow);
        }
        this.priceTopRow = topRow;
      }
    }
    if (!overflow) this.priceTopRow = null;
    const tickPx = pxPerRow / group;
    const topBoundaryTick = (topRow + 1) * group;
    const yForTick = (tick) => plotTop + (topBoundaryTick - (tick + 0.5)) * tickPx;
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
      visibleCount,
      startIndex,
      endIndex,
      visibleBars,
      minRow,
      maxRow,
      topRow,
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

    const halfWidth = (slotWidth - 26) / 2;
    const scaleBasis = settings.scaling ?? 'bar';

    for (let slot = 0; slot < visibleBars.length; slot += 1) {
      const bar = visibleBars[slot];
      const prepared = bar._fp ?? this.prepareBar(bar);
      const { displayRows } = prepared;
      const slotLeft = plotLeft + slot * slotWidth;
      const barCenter = slotLeft + (slotWidth - 14) / 2 + 3;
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

        // Bid x Ask text — always rendered for every price row.
        const fontSize = clamp(pxPerRow * 0.62, 7, settings.maxFontSize ?? 12);
        ctx.font = `${fontSize}px ui-monospace, Consolas, "Cascadia Mono", monospace`;
        ctx.textBaseline = 'middle';
        const bidText = formatGridNumber(row.bidVolume);
        const askText = formatGridNumber(row.askVolume);
        const neutralSuffix = row.neutralVolume > 0 ? ` +${formatGridNumber(row.neutralVolume)}?` : '';
        const xText = ' x ';
        const bidWidth = ctx.measureText(bidText).width;
        const xWidth = ctx.measureText(xText).width;
        const askWidth = ctx.measureText(askText).width;
        const suffixWidth = neutralSuffix ? ctx.measureText(neutralSuffix).width : 0;
        const totalWidth = bidWidth + xWidth + askWidth + suffixWidth;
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
    ctx.textAlign = 'right';
    ctx.fillStyle = COLORS.dim;
    const hints = this.layout.overflow
      ? 'Drag / Shift+wheel pan · Ctrl+wheel zoom · dbl-click reset'
      : 'Wheel scroll · Shift+wheel pan · dbl-click reset';
    ctx.fillText(hints, plotRight - 6, cssHeight - 13);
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
    this.onHover({
      bar: info.bar,
      stats,
      row,
      text: row
        ? `#${info.bar.seq} ${info.bar.sessionKind === 'rth' ? 'RTH' : 'ON'} ${info.bar.sessionDate} · ${formatCT(info.bar.startTimeMs / 1000, true)}–${formatCT(info.bar.endTimeMs / 1000, true)} CT\n` +
          `Bar V ${formatVolume(stats.volume)} · Δ ${stats.delta >= 0 ? '+' : ''}${formatVolume(stats.delta)} (${stats.deltaPct.toFixed(1)}%) · POC ${stats.pocPrice !== null ? formatPriceValue(stats.pocPrice, this.precision()) : '—'}\n` +
          `Price ${formatPriceValue(row.priceLow, this.precision())}${row.priceHigh !== row.priceLow ? `–${formatPriceValue(row.priceHigh, this.precision())}` : ''} · Bid ${formatVolume(row.bidVolume)} x Ask ${formatVolume(row.askVolume)}${row.neutralVolume > 0 ? ` · neutral ${formatVolume(row.neutralVolume)}` : ''}\n` +
          `Row total ${formatVolume(row.totalVolume)} · Δ ${row.askVolume - row.bidVolume >= 0 ? '+' : ''}${formatVolume(row.askVolume - row.bidVolume)}${row.askImbalance ? ' · Ask imbalance' : ''}${row.bidImbalance ? ' · Bid imbalance' : ''}`
        : `#${info.bar.seq} ${formatCT(info.bar.startTimeMs / 1000, true)}–${formatCT(info.bar.endTimeMs / 1000, true)} CT · V ${formatVolume(stats.volume)} · Δ ${stats.delta >= 0 ? '+' : ''}${formatVolume(stats.delta)}`,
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
    const settings = this.settings?.footprint ?? {};
    if (event.ctrlKey) {
      const current = this.zoomPx ?? layout.pxPerRow;
      const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
      this.zoomPx = clamp(current * factor, 14, 80);
      this.render();
      return;
    }
    if (event.shiftKey) {
      const deltaRows = Math.sign(event.deltaY) * (event.deltaMode === 1 ? 2 : 1);
      const currentTop = this.priceTopRow ?? layout.topRow;
      this.priceTopRow = currentTop + deltaRows;
      this.zoomPx = this.zoomPx ?? layout.pxPerRow;
      this.render();
      return;
    }
    const step = event.deltaMode === 1 ? 1 : Math.max(1, Math.round(Math.abs(event.deltaY) / 40));
    if (event.deltaY > 0) this.barOffsetFromEnd += step;
    else if (event.deltaY < 0) this.barOffsetFromEnd -= step;
    else if (event.deltaX > 0) this.barOffsetFromEnd += Math.max(1, Math.round(event.deltaX / 40));
    else if (event.deltaX < 0) this.barOffsetFromEnd -= Math.max(1, Math.round(-event.deltaX / 40));
    this.clampView();
    void settings;
    this.render();
  }
}
