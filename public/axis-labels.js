// Right price-axis labels and the Lightweight Charts primitive that renders them.
import {
  formatPriceValue,
  layoutLabelEntries,
  planSessionLevelLabels,
  planValueAreaOverlayLabels,
} from './chart-core.js';
import { chartLabelHitKey } from './probability-core.js';

export const AXIS_LABEL_FONT_SIZE = 12;
export const AXIS_LABEL_MIN_GAP = 22;
export const AXIS_LABEL_MARGIN = 12;
export const FULL_VWAP_BLUE = '#4da3ff';

export const AXIS_LABEL_COLORS = Object.freeze({
  vpoc: Object.freeze({ back: '#ffd400', text: '#241a00' }),
  valueArea: Object.freeze({ back: '#f2c94c', text: '#1f1700' }),
  previousValueArea: Object.freeze({ back: '#8da8e8', text: '#0e1730' }),
  previousVpoc: Object.freeze({ back: '#c4ad62', text: '#1e1700' }),
  eth: Object.freeze({ back: '#b9a0ff', text: '#140b24' }),
  fullVwap: Object.freeze({ back: FULL_VWAP_BLUE, text: '#061326' }),
  rth: Object.freeze({ back: '#7ee787', text: '#0f1f14' }),
  ib: Object.freeze({ back: '#a6ecc0', text: '#0d2118' }),
  rthVwap: Object.freeze({ back: '#f2eef8', text: '#17121f' }),
  hit: Object.freeze({ back: '#3a304b', text: '#c4b8d4' }),
});

/** Overlay a combining long stroke on every character for hit axis tags. */
export function strikeThroughText(text) {
  if (text === null || text === undefined) return '';
  return Array.from(String(text))
    .map((char) => `${char}\u0336`)
    .join('');
}

export function axisLabelColors(item) {
  if (!item || typeof item !== 'object') return AXIS_LABEL_COLORS.valueArea;
  if (item.hit) return AXIS_LABEL_COLORS.hit;
  const kind = String(item.kind || '');
  if (kind === 'vpoc') return AXIS_LABEL_COLORS.vpoc;
  if (kind.startsWith('prev-')) {
    return kind === 'prev-vpoc'
      ? AXIS_LABEL_COLORS.previousVpoc
      : AXIS_LABEL_COLORS.previousValueArea;
  }
  if (kind === 'vah' || kind === 'val' || kind === 'both') return AXIS_LABEL_COLORS.valueArea;
  if (kind.startsWith('eth-') || kind === 'onvpoc') return AXIS_LABEL_COLORS.eth;
  if (kind === 'full-vwap') return AXIS_LABEL_COLORS.fullVwap;
  if (kind === 'rth-vwap') return AXIS_LABEL_COLORS.rthVwap;
  if (item.group === 'ib' || kind === 'ibh' || kind === 'ibl' || kind.startsWith('ib-2x')) {
    return AXIS_LABEL_COLORS.ib;
  }
  if (item.group === 'rth' || kind.startsWith('rth-')) return AXIS_LABEL_COLORS.rth;
  return AXIS_LABEL_COLORS.valueArea;
}

/**
 * Plan all right-edge labels as one collision-free stack on the native price
 * axis. Each item carries the text, y coordinate, hit state, and axis colors.
 */
export function planPriceAxisLabels({
  valueArea = null,
  previousValueArea = null,
  previousRthClose = null,
  sessionLevels = null,
  priceToY,
  height,
  precision = 2,
  touched = null,
  minGap = AXIS_LABEL_MIN_GAP,
  margin = AXIS_LABEL_MARGIN,
}) {
  if (typeof priceToY !== 'function' || !Number.isFinite(Number(height))) return [];
  const heightNum = Number(height);
  if (heightNum <= 0) return [];

  const coord = (price) => {
    if (price === null || price === undefined || !Number.isFinite(Number(price))) return null;
    const y = priceToY(Number(price));
    return y !== null && y !== undefined && Number.isFinite(Number(y)) ? Number(y) : null;
  };

  const va = valueArea && typeof valueArea === 'object' ? valueArea : null;
  const previous =
    previousValueArea && typeof previousValueArea === 'object' ? previousValueArea : null;
  const yPrevious = previous
    ? { vpoc: coord(previous.vpoc), vah: coord(previous.vah), val: coord(previous.val) }
    : null;

  const valueAreaLayouts = planValueAreaOverlayLabels({
    vah: va?.vah ?? null,
    val: va?.val ?? null,
    yVah: va ? coord(va.vah) : null,
    yVal: va ? coord(va.val) : null,
    previous,
    yPrevious,
    height: heightNum,
    precision,
    minGap,
    margin,
    partial: va?.complete === false,
  });
  const sessionLayouts = planSessionLevelLabels({
    eth: sessionLevels?.eth ?? null,
    rth: sessionLevels?.rth ?? null,
    fullVwap: sessionLevels?.fullVwap ?? null,
    priceToY: coord,
    height: heightNum,
    precision,
    minGap,
    margin,
  });
  const extraLayouts = [];
  if (
    va &&
    va.vpoc !== null &&
    va.vpoc !== undefined &&
    Number.isFinite(Number(va.vpoc))
  ) {
    const yVpoc = coord(va.vpoc);
    if (yVpoc !== null && yVpoc >= margin && yVpoc <= heightNum - margin) {
      const price = Number(va.vpoc);
      const suffix = va.complete === false ? '*' : '';
      extraLayouts.push({
        kind: 'vpoc',
        price,
        y: yVpoc,
        text: `VPOC ${formatPriceValue(price, precision)}${suffix}`,
      });
    }
  }
  if (
    previousRthClose !== null &&
    previousRthClose !== undefined &&
    Number.isFinite(Number(previousRthClose))
  ) {
    const yPreviousRthClose = coord(previousRthClose);
    if (
      yPreviousRthClose !== null &&
      yPreviousRthClose >= margin &&
      yPreviousRthClose <= heightNum - margin
    ) {
      const price = Number(previousRthClose);
      extraLayouts.push({
        kind: 'prev-rth-close',
        price,
        y: yPreviousRthClose,
        text: `prev RTH CLOSE ${formatPriceValue(price, precision)}`,
      });
    }
  }
  const layouts = layoutLabelEntries(
    [...valueAreaLayouts, ...sessionLayouts, ...extraLayouts],
    heightNum,
    minGap,
    margin,
  );
  const touchedMap = touched && typeof touched === 'object' ? touched : null;
  return layouts.map((item) => {
    const hitKey = chartLabelHitKey(item.kind);
    const hit = Boolean(hitKey && touchedMap && touchedMap[hitKey]);
    const colors = axisLabelColors({ ...item, hit });
    return {
      ...item,
      hit,
      backColor: colors.back,
      textColor: colors.text,
    };
  });
}

function buildAxisViews(items) {
  return items.map((item) => ({
    coordinate: () => item.y,
    text: () => (item.hit ? strikeThroughText(item.text) : item.text),
    textColor: () => item.textColor,
    backColor: () => item.backColor,
    visible: () => true,
    tickVisible: () => true,
  }));
}

/**
 * Lightweight Charts v4.1+ series primitive exposing the planned labels through
 * priceAxisViews(). The library handles axis width, overlap with native ticks,
 * price lines, and the crosshair, and calls updateAllViews() on viewport changes.
 */
export function createPriceAxisLabelPrimitive() {
  let attached = null;
  let data = null;
  let views = [];

  const refresh = () => {
    if (!attached || !data) {
      if (views.length > 0) views = [];
      return;
    }
    const { chart, series } = attached;
    const pane = chart && typeof chart.paneSize === 'function' ? chart.paneSize() : null;
    const height = pane && Number.isFinite(Number(pane.height)) ? Number(pane.height) : 0;
    if (height <= 0) {
      if (views.length > 0) views = [];
      return;
    }
    const items = planPriceAxisLabels({
      ...data,
      priceToY: (price) => series.priceToCoordinate(Number(price)),
      height,
    });
    views = buildAxisViews(items);
  };

  return {
    attached(params) {
      attached = params;
    },
    detached() {
      attached = null;
      views = [];
    },
    updateAllViews() {
      refresh();
    },
    priceAxisViews() {
      return views;
    },
    setData(nextData) {
      data = nextData && typeof nextData === 'object' ? nextData : null;
      refresh();
      if (attached && typeof attached.requestUpdate === 'function') attached.requestUpdate();
    },
  };
}
