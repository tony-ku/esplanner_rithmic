// Dedicated canvas renderer for TPO / Market Profile charts.

import { formatCT, formatPriceValue, formatVolume } from './chart-core.js';
import { letterForBracket, priceToTicks } from './tpo-core.js';

const COLORS = {
  bg: '#150a24',
  grid: 'rgba(42, 22, 63, 0.75)',
  border: '#4a2352',
  text: '#c9a0ff',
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
    this.scrollX = 0;
    this.layout = null;
    this.hover = null;
    this.dragging = null;
    this.pointerInside = false;
    this._onPointerDown = (e) => this.handlePointerDown(e);
    this._onPointerMove = (e) => this.handlePointerMove(e);
    this._onPointerUp = (e) => this.handlePointerUp(e);
    this._onPointerLeave = () => this.handlePointerLeave();
    this._onWheel = (e) => this.handleWheel(e);
    this._onDblClick = () => {
      this.scrollX = 0;
      this.render();
    };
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

  setData({ profiles, instrument, settings, status }) {
    const previousKeys = this.profiles.map((profile) => profile.sessionKey).join('|');
    this.profiles = Array.isArray(profiles) ? profiles : [];
    const nextKeys = this.profiles.map((profile) => profile.sessionKey).join('|');
    this.instrument = instrument ?? this.instrument;
    this.settings = settings ?? this.settings;
    this.status = status ?? this.status;
    if (previousKeys !== nextKeys) this.scrollX = 0;
    this.render();
  }

  setStatus(status) {
    this.status = status;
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
    const letterTicks = Math.max(1, Number(settings.letterTicks) || 1);
    const axisWidth = 66;
    const plotLeft = 10;
    const plotRight = cssWidth - axisWidth;
    const headerHeight = 34;
    const footerHeight = 26;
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
    for (const profile of this.profiles) {
      for (const row of profile.rows) {
        if (minRow === null || row.rowIndex < minRow) minRow = row.rowIndex;
        if (maxRow === null || row.rowIndex > maxRow) maxRow = row.rowIndex;
      }
    }
    if (minRow === null || maxRow === null) {
      this.layout = null;
      return;
    }
    const rowCount = maxRow - minRow + 1;
    const rowHeight = plotHeight / rowCount;
    const tickPx = rowHeight / letterTicks;
    const topBoundaryTick = (maxRow + 1) * letterTicks;
    const yForTick = (tick) => plotTop + (topBoundaryTick - (tick + 0.5)) * tickPx;
    const rowY = (rowIndex) => yForTick(rowIndex * letterTicks + (letterTicks - 1) / 2);

    const cellWidth = 11;
    const profileGap = 18;
    const volumeBarsWidth = settings.showVolumeBars ? 54 : 0;
    const volumeGap = volumeBarsWidth > 0 ? 8 : 0;
    const colInfo = [];
    let totalWidth = 0;
    for (const profile of this.profiles) {
      let columnCount = 1;
      if (settings.splitColumns) {
        columnCount = Math.max(1, profile.bracketCount || 1);
      } else {
        columnCount = 1;
        for (const row of profile.rows) {
          if (row.tpoCount > columnCount) columnCount = row.tpoCount;
        }
      }
      const bodyWidth = columnCount * cellWidth;
      const width = bodyWidth + volumeGap + volumeBarsWidth;
      colInfo.push({ columnCount, bodyWidth, width, x: totalWidth });
      totalWidth += width + profileGap;
    }
    const maxScroll = Math.max(0, totalWidth - profileGap - plotWidth);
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
      rowHeight,
      minRow,
      maxRow,
      letterTicks,
      tickSize,
      precision: this.precision(),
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

    // Global horizontal price grid.
    const labelEvery = Math.max(1, Math.ceil(10 / Math.max(1, rowHeight)));
    for (let rowIndex = maxRow; rowIndex >= minRow; rowIndex -= 1) {
      const y = rowY(rowIndex);
      ctx.strokeStyle = COLORS.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotLeft, Math.round(y - rowHeight / 2) + 0.5);
      ctx.lineTo(plotRight, Math.round(y - rowHeight / 2) + 0.5);
      ctx.stroke();
      void labelEvery;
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
      const rowMap = new Map(profile.rows.map((row) => [row.rowIndex, row]));
      const maxTpo = Math.max(1, ...profile.rows.map((row) => row.tpoCount));
      const maxVolume = Math.max(1, ...profile.rows.map((row) => row.volume));
      const profileColorMode = settings.colorMode ?? 'bracket';

      // Value area band.
      if (settings.showVA && profile.valRowIndex !== null && profile.vahRowIndex !== null) {
        const yTop = rowY(profile.vahRowIndex) - rowHeight / 2;
        const yBottom = rowY(profile.valRowIndex) + rowHeight / 2;
        ctx.fillStyle = COLORS.vaFill;
        ctx.fillRect(bodyX, yTop, info.bodyWidth, yBottom - yTop);
      }

      // Rows.
      for (const row of profile.rows) {
        const y = rowY(row.rowIndex);
        if (y < plotTop - rowHeight || y > plotBottom + rowHeight) continue;
        const top = y - rowHeight / 2;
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
        const letters = row.letters;
        const drawLetters = settings.display !== 'blocks' && rowHeight >= 8;
        if (drawLetters) {
          ctx.font = `${clamp(rowHeight * 0.85, 8, 12)}px ui-monospace, Consolas, monospace`;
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
        } else if (rowHeight >= 3) {
          const height = Math.max(1.5, rowHeight - 1.5);
          for (let i = 0; i < letters.length; i += 1) {
            const bracketIdx = letters[i];
            const column = settings.splitColumns ? bracketIdx : i;
            const cx = bodyX + column * cellWidth;
            if (cx + cellWidth < plotLeft || cx > plotRight) continue;
            ctx.fillStyle = rowColor(bracketIdx);
            ctx.fillRect(cx + 0.75, top + 0.75, cellWidth - 1.5, height);
          }
        } else {
          const scale = maxTpo > 0 ? row.tpoCount / maxTpo : 0;
          const width = Math.max(1, scale * info.bodyWidth);
          ctx.fillStyle = 'rgba(201, 160, 255, 0.55)';
          ctx.fillRect(bodyX, top, width, Math.max(1, rowHeight - 0.4));
        }

        // Singles marker.
        if (settings.showSingles && profile.singlesRowIndices?.has(row.rowIndex)) {
          ctx.strokeStyle = COLORS.amber;
          ctx.lineWidth = 1;
          ctx.strokeRect(bodyX + 0.5, top + 0.75, info.bodyWidth - 1, Math.max(1, rowHeight - 1.5));
        }

        // POC row marker.
        if (settings.showPOC && profile.pocRowIndex === row.rowIndex) {
          ctx.strokeStyle = COLORS.amber;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(bodyX - 3, y);
          ctx.lineTo(bodyX + info.bodyWidth + 3, y);
          ctx.stroke();
        }

        // Volume bars.
        if (settings.showVolumeBars && row.volume > 0) {
          const width = (row.volume / maxVolume) * volumeBarsWidth;
          const isVolumePoc = profile.volumePocRowIndex === row.rowIndex;
          ctx.fillStyle = isVolumePoc ? 'rgba(255, 212, 0, 0.7)' : COLORS.volume;
          ctx.fillRect(volumeX, top + rowHeight * 0.15, Math.max(0.5, width), Math.max(1, rowHeight * 0.7));
        }
      }

      // VAH / VAL lines.
      if (settings.showVA && profile.valRowIndex !== null && profile.vahRowIndex !== null) {
        ctx.strokeStyle = COLORS.vaLine;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        for (const idx of [profile.vahRowIndex, profile.valRowIndex]) {
          if (idx < minRow || idx > maxRow) continue;
          const y = rowY(idx);
          ctx.beginPath();
          ctx.moveTo(bodyX - 2, y);
          ctx.lineTo(bodyX + info.bodyWidth + 2, y);
          ctx.stroke();
        }
        ctx.setLineDash([]);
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
          ctx.lineTo(bodyX + info.bodyWidth, y);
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
          ctx.beginPath();
          ctx.moveTo(volumeX, y);
          ctx.lineTo(volumeX + volumeBarsWidth, y);
          ctx.stroke();
        }
      }

      // Hover highlight row across the profile.
      if (this.hover && this.pointerInside && this.hover.profileIndex === pIndex && this.hover.rowIndex !== null) {
        const y = rowY(this.hover.rowIndex);
        ctx.strokeStyle = 'rgba(255, 212, 0, 0.45)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.strokeRect(bodyX - 2.5, y - rowHeight / 2 + 0.5, info.bodyWidth + 4, Math.max(1, rowHeight - 1));
        ctx.setLineDash([]);
      }

      profileByX.push({ profile, info, bodyX, volumeX, rowMap });
    }
    ctx.restore();

    // Header labels per profile.
    for (const entry of profileByX) {
      if (!entry) continue;
      const { profile, info, bodyX } = entry;
      ctx.save();
      ctx.beginPath();
      ctx.rect(Math.max(plotLeft, bodyX), 4, Math.min(info.width + profileGap - 2, plotRight - bodyX), headerHeight - 4);
      ctx.clip();
      ctx.font = '10px ui-monospace, Consolas, monospace';
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      ctx.fillStyle = COLORS.text;
      const kind = profile.sessionKind === 'rth' ? 'RTH' : 'ON';
      ctx.fillText(`${kind} ${profile.sessionDate}`, bodyX, 14);
      ctx.fillStyle = COLORS.dim;
      const vaText =
        profile.pocPrice !== null && profile.pocPrice !== undefined
          ? `POC ${formatPriceValue(profile.pocPrice, this.precision())} · TPO ${profile.tpoCount} · V ${formatVolume(profile.volume)}`
          : `TPO ${profile.tpoCount} · V ${formatVolume(profile.volume)}`;
      ctx.fillText(vaText, bodyX, 27);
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
    for (let rowIndex = maxRow; rowIndex >= minRow; rowIndex -= 1) {
      if ((maxRow - rowIndex) % labelEvery !== 0 && rowIndex !== minRow) continue;
      const y = rowY(rowIndex);
      if (y < plotTop || y > plotBottom) continue;
      const price = rowIndex * letterTicks * tickSize;
      ctx.fillStyle = COLORS.dim;
      ctx.fillText(formatPriceValue(price, this.precision()), plotRight + 7, y);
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
    ctx.fillText(
      `TPO · ${settings.bracketMinutes}m brackets · ${letterTicks} tick${letterTicks === 1 ? '' : 's'}/row · ${settings.valueAreaMethod === 'B' ? 'VA-B' : 'VA-A'} ${settings.valueAreaPercent}% · IB ${settings.ibMinutes}m · OR ${settings.orMinutes}m`,
      plotLeft,
      plotBottom + 7,
    );
  }

  locateEvent(event) {
    const layout = this.layout;
    if (!layout) return null;
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (x < layout.plotLeft || x > layout.plotRight || y < layout.plotTop || y > layout.plotBottom) return null;
    const rowIndex = Math.round(layout.maxRow - (y - layout.plotTop) / layout.rowHeight - 0.5);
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
      if (settingsHas(this.settings, 'splitColumns')) {
        // column -> bracket index
        if (info.column !== null && info.column >= 0) {
          const bracketIdx = this.settings?.tpo?.splitColumns ? info.column : row.letters[info.column];
          if (bracketIdx !== undefined && row.letters.includes(bracketIdx)) {
            const bracket = profile.brackets.find((b) => b.index === bracketIdx);
            letterText = ` · ${bracketLetter(bracketIdx)} ${bracket ? `${formatCT(bracket.startMs / 1000, false)}–${formatCT(bracket.endMs / 1000, false)} V ${formatVolume(bracket.volume)}` : ''}`;
          }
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

  handlePointerDown(event) {
    if (event.button !== 0) return;
    const layout = this.layout;
    if (!layout || layout.maxScroll <= 0) return;
    this.dragging = { startX: event.clientX, scrollX: this.scrollX };
    this.canvas.setPointerCapture?.(event.pointerId);
  }

  handlePointerMove(event) {
    if (this.dragging) {
      const dx = event.clientX - this.dragging.startX;
      this.scrollX = clamp(this.dragging.scrollX - dx, 0, this.layout?.maxScroll ?? 0);
      this.render();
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
    if (!layout || layout.maxScroll <= 0) return;
    event.preventDefault();
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    this.scrollX = clamp(this.scrollX + delta, 0, layout.maxScroll);
    this.render();
  }
}

function settingsHas(settings, key) {
  return Boolean(settings && settings.tpo && key in settings.tpo);
}
