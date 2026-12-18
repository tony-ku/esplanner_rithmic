// Dedicated canvas renderer for TPO / Market Profile charts.
// Readable letter/block row heights are preserved with vertical scroll/zoom
// instead of shrinking whole multi-session price ranges into thin stripes.

import { formatCT, formatPriceValue, formatVolume } from './chart-core.js';
import {
  computeTpoViewport,
  letterForBracket,
  priceToTicks,
  TPO_MIN_ROW_HEIGHT,
} from './tpo-core.js';

const COLORS = {
  bg: '#150a24',
  grid: 'rgba(42, 22, 63, 0.75)',
  border: '#4a2352',
  text: '#c9a0ff',
  bright: '#e8e0f2',
  dim: '#7d6b98',
  amber: '#ffd400',
  violet: '#9d7bff',
  ib: '#6fa8ff',
  or: '#f5a623',
  palette: [
    '#ff6b8a',
    '#7ee787',
    '#f5a623',
    '#c9a0ff',
    '#6fa8ff',
    '#ffd400',
    '#ff9f6b',
    '#7fe3e0',
    '#d58cff',
    '#a8e06e',
    '#ff7fd0',
    '#9fb2ff',
  ],
  vaFill: 'rgba(255, 212, 0, 0.07)',
  vaLine: 'rgba(255, 212, 0, 0.72)',
  volume: 'rgba(157, 123, 255, 0.55)',
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function bracketLetter(index) {
  return letterForBracket(index);
}

export class TpoChart {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onHover = options.onHover ?? null;
    this.profiles = [];
    this.instrument = null;
    this.settings = null;
    this.status = null;
    this.lastPrice = null;
    this.lastTradeTimeMs = null;
    this.scrollX = 0;
    this.scrollPx = 0;
    this.zoomPx = null;
    this.topRow = null;
    this.viewSignature = '';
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

  resetView() {
    this.scrollX = 0;
    this.scrollPx = 0;
    this.zoomPx = null;
    this.topRow = null;
    this.render();
  }

  setData({ profiles, instrument, settings, status }) {
    this.profiles = Array.isArray(profiles) ? profiles : [];
    this.instrument = instrument ?? this.instrument;
    this.settings = settings ?? this.settings;
    this.status = status ?? this.status;
    const tpo = this.settings?.tpo ?? {};
    const signature = `${this.profiles.map((profile) => profile.sessionKey).join('|')}|${tpo.letterTicks}|${tpo.display}`;
    if (signature !== this.viewSignature) {
      this.viewSignature = signature;
      this.scrollX = 0;
      this.scrollPx = 0;
      this.zoomPx = null;
      this.topRow = null;
    }
    this.render();
  }

  setStatus(status) {
    this.status = status;
  }

  setLivePrice(price, timeMs = null) {
    const numeric = Number(price);
    const nextPrice = Number.isFinite(numeric) && numeric > 0 ? numeric : null;
    const nextTime = Number.isFinite(Number(timeMs)) ? Number(timeMs) : null;
    if (nextPrice === this.lastPrice && nextTime === this.lastTradeTimeMs) return;
    this.lastPrice = nextPrice;
    this.lastTradeTimeMs = nextTime;
    this.render();
  }

  tickSize() {
    const tick = Number(this.instrument?.tickSize);
    return Number.isFinite(tick) && tick > 0 ? tick : 0.25;
  }

  precision() {
    const p = this.instrument?.pricePrecision;
    return Number.isInteger(p) ? p : 2;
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

    const settings = this.settings?.tpo ?? {};
    const tickSize = this.tickSize();
    const precision = this.precision();
    const letterTicks = Math.max(1, Number(settings.letterTicks) || 1);
    const axisWidth = 76;
    const plotLeft = 12;
    const plotRight = cssWidth - axisWidth;
    const headerHeight = 46;
    const footerHeight = 32;
    const plotTop = headerHeight;
    const plotBottom = cssHeight - footerHeight;
    const plotWidth = plotRight - plotLeft;
    const plotHeight = plotBottom - plotTop;

    if (!this.profiles.length || plotWidth < 40 || plotHeight < 40) {
      this.layout = null;
      ctx.fillStyle = COLORS.text;
      ctx.font = '12px ui-monospace, Consolas, monospace';
      ctx.textAlign = 'center';
      const msg = this.status?.loading ? 'Loading TPO minute data…' : 'No TPO profiles loaded yet';
      ctx.fillText(msg, cssWidth / 2, cssHeight / 2);
      return;
    }

    let minRow = null;
    let maxRow = null;
    const allRowIndexes = [];
    for (const profile of this.profiles) {
      for (const row of profile.rows) {
        if (minRow === null || row.rowIndex < minRow) minRow = row.rowIndex;
        if (maxRow === null || row.rowIndex > maxRow) maxRow = row.rowIndex;
        if (row.tpoCount > 0) allRowIndexes.push(row.rowIndex);
      }
    }
    if (minRow === null || maxRow === null) {
      this.layout = null;
      return;
    }

    const lastProfile = this.profiles[this.profiles.length - 1];
    const anchorPrice =
      Number.isFinite(Number(lastProfile.close)) && Number(lastProfile.close) > 0
        ? Number(lastProfile.close)
        : Number.isFinite(Number(lastProfile.pocPrice))
          ? Number(lastProfile.pocPrice)
          : null;
    const anchorRow =
      anchorPrice !== null
        ? Math.floor(priceToTicks(anchorPrice, tickSize) / letterTicks)
        : maxRow;

    let viewport = computeTpoViewport({
      minRow,
      maxRow,
      plotHeight,
      plotTop,
      zoomPx: this.zoomPx,
      displayMode: settings.display ?? 'letters',
      topRow: this.topRow,
      anchorRow,
    });
    // Never show an entirely empty price window (e.g. the gap between two
    // session ranges): snap the viewport to the nearest traded price row.
    if (viewport.overflow && allRowIndexes.length > 0) {
      const span = Math.max(1, Math.floor(plotHeight / viewport.pxPerRow));
      const lowWindow = viewport.topRow - span + 1;
      let hasData = false;
      let nearestAbove = null;
      let nearestBelow = null;
      for (const idx of allRowIndexes) {
        if (idx >= lowWindow && idx <= viewport.topRow) {
          hasData = true;
          break;
        }
        if (idx > viewport.topRow && (nearestAbove === null || idx < nearestAbove)) nearestAbove = idx;
        if (idx < lowWindow && (nearestBelow === null || idx > nearestBelow)) nearestBelow = idx;
      }
      if (!hasData) {
        const aboveDistance = nearestAbove === null ? Number.POSITIVE_INFINITY : nearestAbove - viewport.topRow;
        const belowDistance = nearestBelow === null ? Number.POSITIVE_INFINITY : lowWindow - nearestBelow;
        let snappedTop = null;
        if (aboveDistance <= belowDistance && nearestAbove !== null) snappedTop = nearestAbove;
        else if (nearestBelow !== null) snappedTop = nearestBelow + span - 1;
        if (snappedTop !== null && snappedTop !== viewport.topRow) {
          this.topRow = snappedTop;
          this.scrollPx = 0;
          viewport = computeTpoViewport({
            minRow,
            maxRow,
            plotHeight,
            plotTop,
            zoomPx: this.zoomPx ?? viewport.pxPerRow,
            displayMode: settings.display ?? 'letters',
            topRow: this.topRow,
            anchorRow,
          });
        }
      }
    }
    // Freeze the initial overflow viewport once so live price updates do not
    // keep recentering/shifting the chart while the user reads or scrolls it.
    if (viewport.overflow && this.zoomPx === null && this.topRow === null) {
      this.zoomPx = viewport.pxPerRow;
      this.topRow = viewport.topRow;
    }
    const { pxPerRow, topRow, overflow, visibleMinRow } = viewport;
    if (!overflow) this.scrollPx = 0;
    else this.scrollPx = clamp(this.scrollPx, 0, Math.max(0, pxPerRow - 0.01));
    const gridTop = viewport.gridTop - this.scrollPx;
    const tickPx = pxPerRow / letterTicks;
    const topBoundaryTick = (topRow + 1) * letterTicks;
    const yForTick = (tick) => gridTop + (topBoundaryTick - (tick + 0.5)) * tickPx;
    const rowY = (rowIndex) => gridTop + (topRow - rowIndex + 0.5) * pxPerRow;

    const cellWidth = 15;
    const volumeBarsWidth = settings.showVolumeBars ? 64 : 0;
    const volumeGap = volumeBarsWidth > 0 ? 12 : 0;
    const colInfo = [];
    let sumWidths = 0;
    for (const profile of this.profiles) {
      let columnCount = 1;
      if (settings.splitColumns) {
        columnCount = Math.max(1, profile.bracketCount || 1);
      } else {
        for (const row of profile.rows) {
          if (row.tpoCount > columnCount) columnCount = row.tpoCount;
        }
      }
      const bodyWidth = columnCount * cellWidth;
      const width = bodyWidth + volumeGap + volumeBarsWidth;
      colInfo.push({ columnCount, bodyWidth, width });
      sumWidths += width;
    }
    const baseGap = 24;
    const spreadGap =
      this.profiles.length > 1 && sumWidths < plotWidth
        ? clamp((plotWidth - sumWidths) / this.profiles.length, baseGap, 150)
        : baseGap;
    const profileGap = spreadGap;
    let cursorX = 0;
    for (let i = 0; i < colInfo.length; i += 1) {
      colInfo[i].x = cursorX;
      cursorX += colInfo[i].width + profileGap;
    }
    const totalWidth = Math.max(0, cursorX - profileGap);
    const maxScroll = Math.max(0, totalWidth - plotWidth);
    this.scrollX = clamp(this.scrollX, 0, maxScroll);

    this.layout = {
      cssWidth,
      cssHeight,
      plotLeft,
      plotRight,
      plotTop,
      plotBottom,
      plotWidth,
      plotHeight,
      pxPerRow,
      minRow,
      maxRow,
      topRow,
      gridTop,
      overflow,
      visibleMinRow,
      letterTicks,
      tickSize,
      precision,
      cellWidth,
      profileGap,
      volumeBarsWidth,
      volumeGap,
      colInfo,
      yForTick,
      rowY,
      maxScroll,
      settings,
    };

    ctx.save();
    ctx.beginPath();
    ctx.rect(plotLeft, plotTop, plotWidth, plotHeight);
    ctx.clip();

    // Global horizontal price grid for visible rows.
    const lowestVisible = Math.max(minRow, visibleMinRow - (this.scrollPx > 0 ? 1 : 0));
    for (let rowIndex = topRow; rowIndex >= lowestVisible; rowIndex -= 1) {
      const yTop = rowY(rowIndex) - pxPerRow / 2;
      ctx.strokeStyle = COLORS.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotLeft, Math.round(yTop) + 0.5);
      ctx.lineTo(plotRight, Math.round(yTop) + 0.5);
      ctx.stroke();
      if ((topRow - rowIndex) % 2 === 0 && pxPerRow >= 4) {
        ctx.fillStyle = 'rgba(255,255,255,0.012)';
        ctx.fillRect(plotLeft, yTop, plotWidth, pxPerRow);
      }
    }

    const profileByX = [];

    for (let pIndex = 0; pIndex < this.profiles.length; pIndex += 1) {
      const profile = this.profiles[pIndex];
      const info = colInfo[pIndex];
      const x0 = plotLeft + info.x - this.scrollX;
      if (x0 > plotRight + 4 || x0 + info.width < plotLeft - 4) {
        profileByX.push(null);
        continue;
      }
      const bodyX = x0;
      const volumeX = x0 + info.bodyWidth + volumeGap;
      const maxTpo = Math.max(1, ...profile.rows.map((row) => row.tpoCount));
      const maxVolume = Math.max(1, ...profile.rows.map((row) => row.volume));
      const profileColorMode = settings.colorMode ?? 'bracket';

      // Subtle column panel for clarity.
      ctx.fillStyle = 'rgba(255, 255, 255, 0.018)';
      ctx.fillRect(bodyX, plotTop, info.width, plotHeight);

      // Value area band (clipped to visible plot).
      if (settings.showVA && profile.valRowIndex !== null && profile.vahRowIndex !== null) {
        const yTop = Math.max(plotTop, rowY(profile.vahRowIndex) - pxPerRow / 2);
        const yBottom = Math.min(plotBottom, rowY(profile.valRowIndex) + pxPerRow / 2);
        if (yBottom > yTop) {
          ctx.fillStyle = COLORS.vaFill;
          ctx.fillRect(bodyX, yTop, info.bodyWidth, yBottom - yTop);
        }
      }

      for (const row of profile.rows) {
        if (row.rowIndex > topRow) continue;
        if (row.rowIndex < lowestVisible) continue;
        const y = rowY(row.rowIndex);
        const top = y - pxPerRow / 2;
        const rowColor = (bracketIdx) => {
          if (profileColorMode === 'mono') return COLORS.text;
          if (profileColorMode === 'count') {
            const ratio = maxTpo > 0 ? row.tpoCount / maxTpo : 0;
            const alpha = 0.35 + 0.65 * ratio;
            return `rgba(201, 160, 255, ${alpha.toFixed(2)})`;
          }
          if (profileColorMode === 'volume') {
            const ratio = maxVolume > 0 ? row.volume / maxVolume : 0;
            const alpha = 0.35 + 0.65 * ratio;
            return `rgba(245, 166, 35, ${alpha.toFixed(2)})`;
          }
          return COLORS.palette[bracketIdx % COLORS.palette.length];
        };

        // Value area row tint.
        if (
          settings.showVA &&
          profile.valRowIndex !== null &&
          profile.vahRowIndex !== null &&
          row.rowIndex >= profile.valRowIndex &&
          row.rowIndex <= profile.vahRowIndex
        ) {
          ctx.fillStyle = 'rgba(255, 212, 0, 0.035)';
          ctx.fillRect(bodyX, top, info.bodyWidth, pxPerRow);
        }

        const letters = row.letters;
        const drawLetters = settings.display !== 'blocks' && pxPerRow >= 11;
        if (drawLetters) {
          const fontSize = clamp(pxPerRow * 0.8, 10, 14);
          ctx.font = `600 ${fontSize}px ui-monospace, Consolas, monospace`;
          ctx.textBaseline = 'middle';
          ctx.textAlign = 'center';
          for (let i = 0; i < letters.length; i += 1) {
            const bracketIdx = letters[i];
            const column = settings.splitColumns ? bracketIdx : i;
            const cx = bodyX + column * cellWidth + cellWidth / 2;
            if (cx < plotLeft - cellWidth || cx > plotRight + cellWidth) continue;
            ctx.fillStyle = rowColor(bracketIdx);
            ctx.fillText(bracketLetter(bracketIdx), cx, y + 0.5);
          }
        } else {
          // Blocks fallback when explicitly chosen or zoomed below letter size.
          const height = Math.max(1.5, pxPerRow - 1.6);
          for (let i = 0; i < letters.length; i += 1) {
            const bracketIdx = letters[i];
            const column = settings.splitColumns ? bracketIdx : i;
            const cx = bodyX + column * cellWidth;
            if (cx + cellWidth < plotLeft || cx > plotRight) continue;
            ctx.fillStyle = rowColor(bracketIdx);
            ctx.fillRect(cx + 0.8, top + 0.8, cellWidth - 1.6, height);
          }
        }

        // POC row highlight.
        if (settings.showPOC && profile.pocRowIndex === row.rowIndex) {
          ctx.fillStyle = 'rgba(255, 212, 0, 0.10)';
          ctx.fillRect(bodyX, top, info.bodyWidth, pxPerRow);
          ctx.strokeStyle = COLORS.amber;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(bodyX - 3, y);
          ctx.lineTo(bodyX + info.bodyWidth + 3, y);
          ctx.stroke();
        }

        // Singles marker: left amber tick plus subtle tint.
        if (settings.showSingles && profile.singlesRowIndices?.has(row.rowIndex)) {
          ctx.fillStyle = 'rgba(245, 166, 35, 0.10)';
          ctx.fillRect(bodyX, top, info.bodyWidth, pxPerRow);
          ctx.fillStyle = COLORS.or;
          ctx.fillRect(bodyX - 4.5, top + 1, 3, Math.max(1, pxPerRow - 2));
        }

        // Volume bars beside the TPO profile.
        if (settings.showVolumeBars && row.volume > 0) {
          const width = (row.volume / maxVolume) * volumeBarsWidth;
          const isVolumePoc = profile.volumePocRowIndex === row.rowIndex;
          ctx.fillStyle = isVolumePoc ? 'rgba(255, 212, 0, 0.72)' : COLORS.volume;
          const barHeight = Math.max(1, pxPerRow * 0.7);
          ctx.fillRect(volumeX, y - barHeight / 2, Math.max(0.5, width), barHeight);
        }

        // Divider line between letters/blocks and volume bars.
        if (settings.showVolumeBars && row.rowIndex === topRow) {
          ctx.strokeStyle = 'rgba(74, 35, 82, 0.6)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(Math.round(volumeX - volumeGap / 2) + 0.5, plotTop);
          ctx.lineTo(Math.round(volumeX - volumeGap / 2) + 0.5, plotBottom);
          ctx.stroke();
        }
      }

      // VAH / VAL lines.
      if (settings.showVA && profile.valRowIndex !== null && profile.vahRowIndex !== null) {
        ctx.strokeStyle = COLORS.vaLine;
        ctx.lineWidth = 1;
        for (const idx of [profile.vahRowIndex, profile.valRowIndex]) {
          const y = rowY(idx);
          if (y < plotTop - pxPerRow || y > plotBottom + pxPerRow) continue;
          ctx.beginPath();
          ctx.moveTo(bodyX - 2, y);
          ctx.lineTo(bodyX + info.bodyWidth + 2, y);
          ctx.stroke();
        }
      }

      // Initial balance and opening range lines.
      if (settings.showIB && profile.ib) {
        ctx.strokeStyle = COLORS.ib;
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 3]);
        for (const price of [profile.ib.high, profile.ib.low]) {
          const y = yForTick(priceToTicks(price, tickSize));
          if (y < plotTop || y > plotBottom) continue;
          ctx.beginPath();
          ctx.moveTo(bodyX - 4, y);
          ctx.lineTo(bodyX + info.bodyWidth + volumeGap + volumeBarsWidth, y);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }
      if (settings.showOR && profile.or) {
        ctx.strokeStyle = COLORS.or;
        ctx.lineWidth = 1;
        for (const price of [profile.or.high, profile.or.low]) {
          const y = yForTick(priceToTicks(price, tickSize));
          if (y < plotTop || y > plotBottom) continue;
          ctx.beginPath();
          ctx.moveTo(bodyX - 4, y);
          ctx.lineTo(bodyX + info.bodyWidth + volumeGap + volumeBarsWidth, y);
          ctx.stroke();
        }
      }

      // Volume VA markers.
      if (settings.showVolumeBars && settings.showVolumeVA && profile.volumePocRowIndex !== null) {
        ctx.strokeStyle = 'rgba(255, 212, 0, 0.35)';
        ctx.lineWidth = 1;
        for (const idx of [profile.volumeValRowIndex, profile.volumeVahRowIndex]) {
          if (idx === null || idx === undefined) continue;
          const y = rowY(idx);
          if (y < plotTop || y > plotBottom) continue;
          ctx.beginPath();
          ctx.moveTo(volumeX, y);
          ctx.lineTo(volumeX + volumeBarsWidth, y);
          ctx.stroke();
        }
      }

      // Hover highlight row across the profile.
      if (this.hover && this.pointerInside && this.hover.profileIndex === pIndex && this.hover.rowIndex !== null) {
        const y = rowY(this.hover.rowIndex);
        if (y >= plotTop - pxPerRow && y <= plotBottom + pxPerRow) {
          ctx.strokeStyle = 'rgba(255, 212, 0, 0.45)';
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.strokeRect(bodyX - 2.5, y - pxPerRow / 2 + 0.5, info.width + 5, Math.max(1, pxPerRow - 1));
          ctx.setLineDash([]);
        }
      }

      profileByX.push({ profile, info, bodyX, volumeX });
    }
    ctx.restore();

    // Live last-price marker (dotted line across the plot + axis pill).
    let liveY = null;
    if (Number.isFinite(this.lastPrice) && this.lastPrice > 0) {
      const y = yForTick(priceToTicks(this.lastPrice, tickSize));
      if (y >= plotTop && y <= plotBottom) {
        liveY = y;
        ctx.save();
        ctx.beginPath();
        ctx.rect(plotLeft, plotTop, plotWidth, plotHeight);
        ctx.clip();
        ctx.strokeStyle = 'rgba(255, 212, 0, 0.85)';
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(plotLeft, Math.round(y) + 0.5);
        ctx.lineTo(plotRight, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = COLORS.amber;
        ctx.beginPath();
        ctx.moveTo(plotRight - 8, y - 4);
        ctx.lineTo(plotRight, y);
        ctx.lineTo(plotRight - 8, y + 4);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    }

    // Vertical scrollbar hint when the price range is scrollable.
    if (overflow) {
      const rowCount = maxRow - minRow + 1;
      const visibleRows = Math.max(1, plotHeight / pxPerRow);
      const thumbHeight = clamp((plotHeight * visibleRows) / rowCount, 26, plotHeight);
      const scrollRange = Math.max(1, rowCount - visibleRows);
      const progress = clamp((maxRow - topRow - this.scrollPx / pxPerRow) / scrollRange, 0, 1);
      const trackX = plotRight - 6;
      ctx.fillStyle = 'rgba(201, 160, 255, 0.14)';
      ctx.fillRect(trackX, plotTop, 4, plotHeight);
      ctx.fillStyle = 'rgba(201, 160, 255, 0.58)';
      ctx.fillRect(trackX, plotTop + progress * (plotHeight - thumbHeight), 4, thumbHeight);
    }

    // Header labels per profile (clipped to each profile's own column).
    for (const entry of profileByX) {
      if (!entry) continue;
      const { profile, info, bodyX } = entry;
      const clipStart = Math.max(plotLeft, bodyX);
      const clipEnd = Math.min(plotRight, bodyX + info.width + profileGap - 10);
      if (clipEnd <= clipStart) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(clipStart, 4, clipEnd - clipStart, headerHeight - 6);
      ctx.clip();
      const labelX = Math.max(clipStart + 2, bodyX);
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      ctx.font = '600 11px ui-monospace, Consolas, monospace';
      ctx.fillStyle = COLORS.bright;
      const kind = profile.sessionKind === 'rth' ? 'RTH' : 'ON';
      ctx.fillText(`${kind} ${profile.sessionDate}`, labelX, 18);
      ctx.font = '10px ui-monospace, Consolas, monospace';
      ctx.fillStyle = COLORS.dim;
      const pocText = profile.pocPrice !== null && profile.pocPrice !== undefined
        ? `POC ${formatPriceValue(profile.pocPrice, precision)}`
        : 'POC —';
      const vaText = profile.vah !== null && profile.val !== null
        ? `VA ${formatPriceValue(profile.val, precision)}–${formatPriceValue(profile.vah, precision)}`
        : '';
      const line2 = `${pocText}${vaText ? ` · ${vaText}` : ''}`;
      ctx.fillText(line2, labelX, 31);
      ctx.fillStyle = COLORS.dim;
      ctx.fillText(`TPO ${profile.tpoCount} · V ${formatVolume(profile.volume)}`, labelX, 42);
      ctx.restore();
    }

    // Right price axis.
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
    const labelEvery = Math.max(1, Math.ceil(10 / Math.max(1, pxPerRow)));
    for (let rowIndex = topRow; rowIndex >= lowestVisible; rowIndex -= 1) {
      if ((topRow - rowIndex) % labelEvery !== 0 && rowIndex !== minRow) continue;
      const y = rowY(rowIndex);
      const price = rowIndex * letterTicks * tickSize;
      ctx.fillStyle = COLORS.dim;
      ctx.fillText(formatPriceValue(price, precision), plotRight + 7, y);
    }
    if (liveY !== null) {
      const pillHeight = 16;
      ctx.fillStyle = COLORS.amber;
      ctx.fillRect(plotRight + 2, liveY - pillHeight / 2, cssWidth - plotRight - 5, pillHeight);
      ctx.fillStyle = '#150a24';
      ctx.font = '600 10px ui-monospace, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(formatPriceValue(this.lastPrice, precision), plotRight + (cssWidth - plotRight) / 2, liveY + 0.5);
      ctx.textAlign = 'left';
    }

    // Bottom footer.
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
    ctx.fillStyle = COLORS.dim;
    const latestProfile = this.profiles[this.profiles.length - 1];
    const latestBrackets = latestProfile?.brackets ?? [];
    const latestBracket = latestBrackets[latestBrackets.length - 1] ?? null;
    const liveBracketText = latestBracket
      ? ` · ${latestProfile.sessionKind === 'rth' ? 'RTH' : 'ON'} ${latestBracket.letter} ${formatCT(latestBracket.startMs / 1000, false)}–${formatCT(latestBracket.endMs / 1000, false)}`
      : '';
    const footerInfo = `TPO · ${settings.bracketMinutes}m · ${letterTicks} tick${letterTicks === 1 ? '' : 's'}/row · ${settings.valueAreaMethod === 'B' ? 'VA-B' : 'VA-A'} ${settings.valueAreaPercent}% · IB ${settings.ibMinutes}m · OR ${settings.orMinutes}m${liveBracketText}`;
    ctx.fillText(footerInfo, plotLeft, plotBottom + 8);
    const infoWidth = ctx.measureText(footerInfo).width;
    const hintText = 'Wheel scroll · Ctrl+wheel zoom · Shift+wheel pan · drag · dbl-click reset';
    const hintWidth = ctx.measureText(hintText).width;
    if (plotLeft + infoWidth + 20 + hintWidth <= plotRight) {
      ctx.textAlign = 'right';
      ctx.fillText(hintText, plotRight - 6, plotBottom + 8);
    }
  }

  locateEvent(event) {
    const layout = this.layout;
    if (!layout) return null;
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (x < layout.plotLeft || x > layout.plotRight || y < layout.plotTop || y > layout.plotBottom) return null;
    const rowFloat = layout.topRow + 0.5 - (y - layout.gridTop) / layout.pxPerRow;
    const rowIndex = Math.round(rowFloat);
    if (rowIndex < layout.minRow || rowIndex > layout.maxRow) return null;
    let profileIndex = -1;
    let column = null;
    for (let i = 0; i < layout.colInfo.length; i += 1) {
      const info = layout.colInfo[i];
      const x0 = layout.plotLeft + info.x - this.scrollX;
      if (x >= x0 && x <= x0 + info.width) {
        profileIndex = i;
        if (x <= x0 + info.bodyWidth) {
          column = Math.floor((x - x0) / layout.cellWidth);
        }
        break;
      }
    }
    if (profileIndex < 0) return null;
    return { profileIndex, rowIndex, column, x, y };
  }

  emitHover(info) {
    if (!this.onHover) return;
    if (!info) {
      this.onHover(null);
      return;
    }
    const profile = this.profiles[info.profileIndex];
    if (!profile) {
      this.onHover(null);
      return;
    }
    const row = profile.rows.find((r) => r.rowIndex === info.rowIndex) ?? null;
    const precision = this.precision();
    const kind = profile.sessionKind === 'rth' ? 'RTH' : 'Evening';
    const sessionLine = `${kind} ${profile.sessionDate} · ${formatCT(profile.sessionStartMs / 1000, false)}–${formatCT(profile.sessionEndMs / 1000, false)} CT`;
    const statsLine =
      `TPO ${profile.tpoCount} · Range ${profile.low !== null && profile.high !== null ? `${formatPriceValue(profile.low, precision)}–${formatPriceValue(profile.high, precision)}` : '—'}` +
      ` · POC ${profile.pocPrice !== null ? formatPriceValue(profile.pocPrice, precision) : '—'}` +
      ` · VAH ${profile.vah !== null ? formatPriceValue(profile.vah, precision) : '—'} / VAL ${profile.val !== null ? formatPriceValue(profile.val, precision) : '—'}` +
      ` · V ${formatVolume(profile.volume)} · Δ ${profile.delta >= 0 ? '+' : ''}${formatVolume(profile.delta)}`;
    let rowLine = '';
    if (row) {
      const priceText =
        row.priceHigh !== row.priceLow
          ? `${formatPriceValue(row.priceLow, precision)}–${formatPriceValue(row.priceHigh, precision)}`
          : formatPriceValue(row.priceLow, precision);
      let letterText = '';
      if (info.column !== null && info.column >= 0) {
        const bracketIdx = this.settings?.tpo?.splitColumns ? info.column : row.letters[info.column];
        if (bracketIdx !== undefined && row.letters.includes(bracketIdx)) {
          const bracket = profile.brackets.find((b) => b.index === bracketIdx);
          letterText = ` · ${bracketLetter(bracketIdx)} ${bracket ? `${formatCT(bracket.startMs / 1000, false)}–${formatCT(bracket.endMs / 1000, false)} V ${formatVolume(bracket.volume)}` : ''}`;
        }
      }
      rowLine =
        `\n${priceText} · TPO ${row.tpoCount} [${row.letterLabels.join('')}] · V ${formatVolume(row.volume)} · Bid ${formatVolume(row.bidVolume)} x Ask ${formatVolume(row.askVolume)}` +
        `${profile.singlesRowIndices?.has(row.rowIndex) ? ' · single' : ''}${letterText}`;
    }
    this.onHover({
      profile,
      row,
      text: `${sessionLine}\n${statsLine}${rowLine}`,
    });
  }

  scrollVerticallyByPixels(deltaPx) {
    const layout = this.layout;
    if (!layout || !layout.overflow) {
      this.scrollPx = 0;
      return;
    }
    const px = layout.pxPerRow;
    const rowCount = layout.maxRow - layout.minRow + 1;
    const visibleRows = Math.max(1, Math.floor(layout.plotHeight / px));
    const minTop = layout.minRow + Math.min(visibleRows - 1, rowCount - 1);
    let top = layout.topRow;
    let offset = this.scrollPx + deltaPx;
    while (offset >= px) {
      if (top <= minTop) {
        offset = 0;
        break;
      }
      top -= 1;
      offset -= px;
    }
    while (offset < 0) {
      if (top >= layout.maxRow) {
        offset = 0;
        break;
      }
      top += 1;
      offset += px;
    }
    if (top < minTop) {
      top = minTop;
      offset = 0;
    }
    if (top > layout.maxRow) {
      top = layout.maxRow;
      offset = 0;
    }
    this.topRow = top;
    this.scrollPx = clamp(offset, 0, Math.max(0, px - 0.01));
    this.zoomPx = this.zoomPx ?? layout.pxPerRow;
    this.hover = null;
    this.emitHover(null);
    this.render();
  }

  handlePointerDown(event) {
    if (event.button !== 0) return;
    const layout = this.layout;
    if (!layout || (layout.maxScroll <= 0 && !layout.overflow)) return;
    this.dragging = {
      startX: event.clientX,
      startY: event.clientY,
      lastY: event.clientY,
      scrollX: this.scrollX,
      pxPerRow: layout.pxPerRow,
      overflow: layout.overflow,
    };
    this.canvas.setPointerCapture?.(event.pointerId);
  }

  handlePointerMove(event) {
    if (this.dragging) {
      const dx = event.clientX - this.dragging.startX;
      const dyStep = event.clientY - this.dragging.lastY;
      this.dragging.lastY = event.clientY;
      const layout = this.layout;
      if (layout) {
        if (layout.maxScroll > 0 && Math.abs(dx) > 2) {
          this.scrollX = clamp(this.dragging.scrollX - dx, 0, layout.maxScroll);
        }
        if (this.dragging.overflow && Math.abs(event.clientY - this.dragging.startY) > 2) {
          this.zoomPx = this.zoomPx ?? this.dragging.pxPerRow;
          this.scrollVerticallyByPixels(-dyStep);
          return;
        }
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
    this.hover = info;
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
    const pointerY = event.clientY - rect.top;
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;

    if (event.ctrlKey || event.altKey) {
      const current = layout.pxPerRow;
      const next = clamp(current * factor, TPO_MIN_ROW_HEIGHT, 90);
      if (Math.abs(next - current) < 0.001) return;
      const rowFloat = clamp(
        layout.topRow + 0.5 - (pointerY - layout.gridTop) / layout.pxPerRow,
        layout.minRow,
        layout.maxRow,
      );
      this.zoomPx = next;
      this.scrollPx = 0;
      const rowCount = layout.maxRow - layout.minRow + 1;
      if (rowCount * next > layout.plotHeight + 0.5) {
        const desiredTop = rowFloat + (pointerY - layout.plotTop) / next - 0.5;
        this.topRow = Math.round(desiredTop);
      } else {
        this.topRow = null;
      }
      this.hover = null;
      this.emitHover(null);
      this.render();
      return;
    }

    if (event.shiftKey) {
      if (layout.maxScroll <= 0) return;
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      this.scrollX = clamp(this.scrollX + delta * 0.5, 0, layout.maxScroll);
      this.hover = null;
      this.emitHover(null);
      this.render();
      return;
    }

    if (!layout.overflow) return;
    const rawDelta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    const pixelDelta = event.deltaMode === 1 ? rawDelta * 30 : rawDelta;
    // A little damping makes mouse-wheel scrolling smooth rather than jumpy.
    this.scrollVerticallyByPixels(pixelDelta * 0.5);
  }
}
