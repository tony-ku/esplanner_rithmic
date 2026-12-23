import {
  buildQuoteView,
  buildVpocStepSeries,
  buildVwapSeries,
  describePreviousValueArea,
  describeValueArea,
  formatCT,
  formatCTDateTime,
  formatPriceValue,
  formatVolume,
  layoutLabelEntries,
  mapStatus,
  planSessionLevelLabels,
  planValueAreaOverlayLabels,
  planVpocExtension,
  sessionBandsFromTimes,
  sessionForEpoch,
} from './chart-core.js';
import { loadSettings, normalizeSettings, saveSettings, DEFAULT_SETTINGS } from './settings-core.js';
import { FootprintChart } from './footprint-chart.js';
import { TpoChart } from './tpo-chart.js';
import { HeatmapChart } from './heatmap-chart.js';
import { buildTpoProfiles } from './tpo-core.js';
import {
  HEATMAP_FINE_LIVE_MS,
  HEATMAP_FINE_TARGET_MS,
  HEATMAP_MAX_VIEW_MS,
  HEATMAP_MID_LIVE_MS,
  HEATMAP_MID_TARGET_MS,
  aggregateHeatmapBuckets,
  planHeatmapHistoryRequest,
} from './heatmap-core.js';
import {
  buildMboActivityIndex,
  describeMboLevelActivity,
  mergeMboActivityBuckets,
} from './mbo-core.js';
import {
  chartLabelHitKey,
  describeProbabilityStudy,
  evaluateReportRowHit,
} from './probability-core.js';

const MODE_STORAGE_KEY = 'rithmic-chart-mode-v1';

const els = {
  chart: document.getElementById('chart'),
  lwChart: document.getElementById('lw-chart'),
  footprintCanvas: document.getElementById('footprint-canvas'),
  tpoCanvas: document.getElementById('tpo-canvas'),
  heatmapCanvas: document.getElementById('heatmap-canvas'),
  heatmapControls: document.getElementById('heatmap-controls'),
  heatmapBrightness: document.getElementById('heatmap-brightness'),
  heatmapBrightnessValue: document.getElementById('heatmap-brightness-value'),
  heatmapLive: document.getElementById('heatmap-live'),
  heatmapPriceIn: document.getElementById('heatmap-price-in'),
  heatmapPriceOut: document.getElementById('heatmap-price-out'),
  heatmapTimeIn: document.getElementById('heatmap-time-in'),
  heatmapTimeOut: document.getElementById('heatmap-time-out'),
  modeSelect: document.getElementById('chart-mode-select'),
  modeStatus: document.getElementById('mode-status'),
  settingsToggle: document.getElementById('settings-toggle'),
  settingsPanel: document.getElementById('settings-panel'),
  settingsBody: document.getElementById('settings-body'),
  settingsClose: document.getElementById('settings-close'),
  settingsReset: document.getElementById('settings-reset'),
  mboToggle: document.getElementById('mbo-toggle'),
  mboPanel: document.getElementById('mbo-panel'),
  mboClose: document.getElementById('mbo-close'),
  mboStatus: document.getElementById('mbo-status'),
  mboLadder: document.getElementById('mbo-ladder'),
  probToggle: document.getElementById('prob-toggle'),
  probPanel: document.getElementById('prob-panel'),
  probClose: document.getElementById('prob-close'),
  probStatus: document.getElementById('prob-status'),
  probBody: document.getElementById('prob-body'),
  chartPane: document.getElementById('chart-pane'),
  symbol: document.getElementById('symbol'),
  exchange: document.getElementById('exchange'),
  feedMeta: document.getElementById('feed-meta'),
  statusBox: document.getElementById('status-box'),
  status: document.getElementById('status'),
  qLast: document.getElementById('q-last'),
  qChange: document.getElementById('q-change'),
  qBid: document.getElementById('q-bid'),
  qBidSize: document.getElementById('q-bid-size'),
  qAsk: document.getElementById('q-ask'),
  qAskSize: document.getElementById('q-ask-size'),
  qSpread: document.getElementById('q-spread'),
  qSpreadTicks: document.getElementById('q-spread-ticks'),
  qVolume: document.getElementById('q-volume'),
  qVwap: document.getElementById('q-vwap'),
  sessionBadge: document.getElementById('session-badge'),
  chartNote: document.getElementById('chart-note'),
  chartEmpty: document.getElementById('chart-empty'),
  chartEmptyTitle: document.querySelector('#chart-empty .chart-empty-title'),
  chartEmptySub: document.getElementById('chart-empty-sub'),
  tooltip: document.getElementById('ohlc-tooltip'),
  staleBanner: document.getElementById('stale-banner'),
  profileCanvas: document.getElementById('profile-canvas'),
  vaLabels: document.getElementById('va-labels'),
  lastBar: document.getElementById('last-bar'),
};

const COLORS = {
  chartBg: '#150a24',
  text: '#c9a0ff',
  grid: '#2a163f',
  border: '#4a2352',
  up: '#7ee787',
  down: '#ff6b8a',
  amber: '#f5a623',
  volumeUp: 'rgba(126, 231, 135, 0.5)',
  volumeDown: 'rgba(255, 107, 138, 0.5)',
};

const state = {
  ws: null,
  wsConnected: false,
  wsRetry: 0,
  wsTimer: null,
  pingTimer: null,
  instrument: null,
  providerStatus: null,
  lastTrade: null,
  quote: null,
  barPeriod: 60,
  serverTime: null,
  barsByTime: new Map(),
  sortedTimes: [],
  lastSnapshotSeq: 0,
  valueArea: null,
  valueAreaLevels: [],
  previousValueArea: null,
  sessionProfiles: [],
  sessionLevels: null,
  rthStudy: null,
  mode: 'candle',
  settings: normalizeSettings(null),
  activeSessionKey: null,
  instrumentKey: null,
  footprint: {
    bars: [],
    status: null,
    loading: false,
    error: null,
    requestId: 0,
    configKey: null,
    mboBuckets: new Map(),
    mboIndex: null,
    mboActivityTimer: 0,
    mboActivityRequestId: 0,
  },
  tpo: {
    minutesByTime: new Map(),
    profiles: [],
    loading: false,
    error: null,
    requestId: 0,
    renderTimer: 0,
  },
  heatmap: {
    bucketsByTime: new Map(),
    status: null,
    loading: false,
    error: null,
    requestId: 0,
    wsSnapshotReceived: false,
    loadFallbackTimer: 0,
    historyLoading: false,
    historyRequestId: 0,
    hasMore: false,
    instrumentKey: null,
    historyErrorShown: false,
    lastCompactionNewestEndMs: 0,
  },
  mbo: {
    open: false,
    snapshot: null,
    subscribed: false,
    renderTimer: 0,
  },
  probabilities: {
    available: false,
    loaded: false,
    loading: false,
    open: false,
    report: null,
    error: null,
    requestId: 0,
  },
};

let chart;
let footprintRenderer;
let tpoRenderer;
let heatmapRenderer;
let modeRenderRaf = 0;
let candleSeries;
let volumeSeries;
let lastVpocStepData = [];
let lastPriceLine = null;
let vpocLine = null;
let vpocLinePrice = null;
let vpocLineTitle = null;
let valueAreaLabelRaf = 0;

const VPOC_COLOR = '#ffd400';

function initChart() {
  chart = LightweightCharts.createChart(els.lwChart, {
    autoSize: true,
    layout: {
      background: { color: COLORS.chartBg },
      textColor: COLORS.text,
      fontSize: 11,
    },
    grid: {
      vertLines: { color: COLORS.grid },
      horzLines: { color: COLORS.grid },
    },
    timeScale: {
      timeVisible: true,
      secondsVisible: false,
      borderColor: COLORS.border,
      tickMarkFormatter: (time) => formatCT(time, false),
    },
    localization: {
      timeFormatter: (time) => formatCT(time, true),
    },
    rightPriceScale: {
      borderColor: COLORS.border,
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal,
    },
  });

  candleSeries = chart.addCandlestickSeries({
    upColor: COLORS.up,
    downColor: COLORS.down,
    borderUpColor: COLORS.up,
    borderDownColor: COLORS.down,
    wickUpColor: COLORS.up,
    wickDownColor: COLORS.down,
    priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
  });

  volumeSeries = chart.addHistogramSeries({
    priceFormat: { type: 'volume' },
    priceScaleId: 'vol',
    color: '#4a2352',
  });
  chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });

  chart.timeScale().subscribeVisibleLogicalRangeChange(() => {
    if (state.mode === 'candle') scheduleValueAreaLabels();
  });

  chart.subscribeCrosshairMove((param) => {
    if (state.mode !== 'candle') return;
    if (!param || !param.time || !param.point || param.point.x < 0 || param.point.y < 0) {
      els.tooltip.hidden = true;
      return;
    }
    const candle = param.seriesData.get(candleSeries);
    const vol = param.seriesData.get(volumeSeries);
    if (!candle) {
      els.tooltip.hidden = true;
      return;
    }
    const precision = precisionFor();
    const up = candle.close >= candle.open;
    const cls = up ? 't-up' : 't-dn';
    const volumeText = vol && Number.isFinite(Number(vol.value)) ? formatVolume(vol.value) : '—';
    els.tooltip.innerHTML =
      `<div class="t-time">${formatCT(param.time, true)} CT</div>` +
      `<div class="t-row"><span class="t-lbl">O</span><span>${formatPriceValue(candle.open, precision)}</span>` +
      `<span class="t-lbl">H</span><span>${formatPriceValue(candle.high, precision)}</span></div>` +
      `<div class="t-row"><span class="t-lbl">L</span><span>${formatPriceValue(candle.low, precision)}</span>` +
      `<span class="t-lbl">C</span><span class="${cls}">${formatPriceValue(candle.close, precision)}</span></div>` +
      `<div class="t-row"><span class="t-lbl">V</span><span>${volumeText}</span></div>`;
    els.tooltip.hidden = false;
  });
}

function precisionFor() {
  const precision = state.instrument?.pricePrecision;
  return Number.isInteger(precision) ? precision : 2;
}

function instrumentKeyFor(instrument) {
  if (!instrument) return '';
  return `${instrument.symbol || ''}|${instrument.exchange || ''}|${instrument.displaySymbol || ''}|${instrument.tickSize ?? ''}|${instrument.pricePrecision ?? ''}`;
}

function applyInstrument() {
  const instrument = state.instrument;
  if (!instrument) return;
  els.symbol.textContent = instrument.displaySymbol || instrument.symbol || '—';
  els.exchange.textContent = instrument.exchange ? `· ${instrument.exchange}` : '';
  const precision = precisionFor();
  const tickSize = Number.isFinite(Number(instrument.tickSize)) && Number(instrument.tickSize) > 0
    ? Number(instrument.tickSize)
    : 0.01;
  const priceFormat = { type: 'price', precision, minMove: tickSize };
  candleSeries.applyOptions({ priceFormat });
  if (state.mode === 'candle') applyValueArea();
  if (state.mode === 'footprint' && footprintRenderer) {
    footprintRenderer.setData({
      bars: state.footprint.bars,
      instrument: state.instrument,
      settings: state.settings,
      status: state.footprint.status,
      preserveView: true,
    });
  }
  if (state.mode === 'tpo') scheduleTpoRecompute();
  if (state.mode === 'heatmap' && heatmapRenderer) {
    heatmapRenderer.setData({
      buckets: [...state.heatmap.bucketsByTime.values()],
      instrument: state.instrument,
      settings: state.settings,
      status: state.heatmap.status,
      preserveView: true,
    });
  }
}

function applyBarPeriodNote() {
  const period = state.barPeriod;
  if (!Number.isFinite(period) || period <= 0) return;
  const label = period % 60 === 0 ? `${period / 60}m` : `${period}s`;
  if (state.mode === 'candle') {
    els.chartNote.textContent = `${label} · CT`;
  } else if (state.mode === 'footprint') {
    const fp = state.settings.footprint;
    const marks = [];
    if (fp.showMboOverlay !== false) marks.push('MBO A/X');
    if (fp.showStopRuns !== false) marks.push('STOPS');
    const formationLabel = fp.rotationMode === 'fast' ? 'fast rotation' : 'confirmed swing';
    els.chartNote.textContent = `Rotation ${fp.rotationTicks}t (${formationLabel}) · ${fp.source === 'rithmic' ? 'Rithmic bid/ask' : 'Tick rule'}${marks.length ? ` · ${marks.join(' · ')}` : ''}`;
  } else if (state.mode === 'heatmap') {
    const hm = state.settings.heatmap;
    const latest = [...state.heatmap.bucketsByTime.values()].sort((a, b) => a.timeMs - b.timeMs).pop();
    const feedLabel = latest?.source === 'l2' ? 'L2 fallback' : 'MBO liquidity';
    els.chartNote.textContent = `Heatmap · ${feedLabel} · ±${hm.depthTicks}t`;
  } else {
    const tpo = state.settings.tpo;
    els.chartNote.textContent = `TPO · ${tpo.bracketMinutes}m · ${tpo.letterTicks}t/row`;
  }
  chart.applyOptions({
    timeScale: {
      timeVisible: true,
      secondsVisible: period < 60,
    },
  });
}

function barToCandle(bar) {
  return { time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close };
}

function barToVolume(bar) {
  return {
    time: bar.time,
    value: bar.volume,
    color: bar.close >= bar.open ? COLORS.volumeUp : COLORS.volumeDown,
  };
}

function isValidBar(bar) {
  return (
    bar &&
    Number.isFinite(Number(bar.time)) &&
    Number(bar.time) > 0 &&
    ['open', 'high', 'low', 'close', 'volume'].every((field) => Number.isFinite(Number(bar[field])))
  );
}

function resetBars(bars) {
  state.barsByTime = new Map();
  state.sortedTimes = [];
  for (const raw of Array.isArray(bars) ? bars : []) {
    if (!isValidBar(raw)) continue;
    const bar = { ...raw, time: Math.floor(Number(raw.time)) };
    state.barsByTime.set(bar.time, bar);
  }
  state.sortedTimes = [...state.barsByTime.keys()].sort((a, b) => a - b);
  if (state.mode === 'candle') {
    const candles = state.sortedTimes.map((time) => barToCandle(state.barsByTime.get(time)));
    const volumes = state.sortedTimes.map((time) => barToVolume(state.barsByTime.get(time)));
    candleSeries.setData(candles);
    volumeSeries.setData(volumes);
    if (state.sortedTimes.length > 0) chart.timeScale().fitContent();
    updateOverlays();
    updateSessionBadge();
    updateLastBar();
    applyVpocSteps();
    scheduleValueAreaLabels();
    return;
  }
  updateOverlays();
  updateSessionBadge();
  updateLastBar();
}

function upsertBars(incoming) {
  if (!Array.isArray(incoming) || incoming.length === 0) return;
  const previousLast = state.sortedTimes.length ? state.sortedTimes[state.sortedTimes.length - 1] : undefined;
  const wasEmpty = state.sortedTimes.length === 0;
  let needsRebuild = false;
  const clean = [];
  for (const raw of incoming) {
    if (!isValidBar(raw)) continue;
    const bar = { ...raw, time: Math.floor(Number(raw.time)) };
    if (previousLast !== undefined && bar.time < previousLast) needsRebuild = true;
    state.barsByTime.set(bar.time, bar);
    clean.push(bar);
  }
  if (clean.length === 0) return;
  clean.sort((a, b) => a.time - b.time);

  if (state.mode === 'candle') {
    if (needsRebuild) {
      state.sortedTimes = [...state.barsByTime.keys()].sort((a, b) => a - b);
      candleSeries.setData(state.sortedTimes.map((time) => barToCandle(state.barsByTime.get(time))));
      volumeSeries.setData(state.sortedTimes.map((time) => barToVolume(state.barsByTime.get(time))));
    } else {
      for (const bar of clean) {
        if (previousLast === undefined || bar.time >= previousLast) {
          candleSeries.update(barToCandle(bar));
          volumeSeries.update(barToVolume(bar));
        }
      }
      state.sortedTimes = [...state.barsByTime.keys()].sort((a, b) => a - b);
    }
    if (wasEmpty && state.sortedTimes.length > 0) chart.timeScale().fitContent();
    updateOverlays();
    updateSessionBadge();
    updateLastBar();
    updatePriceLine();
    applyVpocSteps();
    scheduleValueAreaLabels();
    return;
  }
  state.sortedTimes = [...state.barsByTime.keys()].sort((a, b) => a - b);
  updateOverlays();
  updateSessionBadge();
  updateLastBar();
}

function updateOverlays() {
  if (state.mode === 'footprint') {
    const loading = state.footprint.loading;
    const error = state.footprint.error;
    const hasBars = Array.isArray(state.footprint.bars) && state.footprint.bars.length > 0;
    const showEmpty = loading || error || !hasBars;
    els.chartEmpty.hidden = !showEmpty;
    if (showEmpty) {
      if (els.chartEmptyTitle) {
        els.chartEmptyTitle.textContent = loading
          ? 'Loading rotation footprint…'
          : error
            ? 'Footprint unavailable'
            : 'Waiting for rotation bars…';
      }
      const statusDetail = state.footprint.status?.detail;
      els.chartEmptySub.textContent = error || statusDetail || (loading ? 'Replaying ticks and building price bars' : 'Waiting for trades');
    }
    updateModeStatus();
    return;
  }
  if (state.mode === 'tpo') {
    const loading = state.tpo.loading;
    const error = state.tpo.error;
    const hasProfiles = Array.isArray(state.tpo.profiles) && state.tpo.profiles.length > 0;
    const showEmpty = loading || error || !hasProfiles;
    els.chartEmpty.hidden = !showEmpty;
    if (showEmpty) {
      if (els.chartEmptyTitle) {
        els.chartEmptyTitle.textContent = loading
          ? 'Loading TPO profiles…'
          : error
            ? 'TPO unavailable'
            : 'Waiting for TPO data…';
      }
      els.chartEmptySub.textContent = error || (loading ? 'Loading canonical minute data' : 'Waiting for minute data');
    }
    updateModeStatus();
    return;
  }
  if (state.mode === 'heatmap') {
    const loading = state.heatmap.loading;
    const error = state.heatmap.error;
    const hasBuckets = state.heatmap.bucketsByTime.size > 0;
    const showEmpty = loading || error || !hasBuckets;
    els.chartEmpty.hidden = !showEmpty;
    if (showEmpty) {
      if (els.chartEmptyTitle) {
        els.chartEmptyTitle.textContent = loading
          ? 'Loading liquidity heatmap…'
          : error
            ? 'Heatmap unavailable'
            : 'Waiting for liquidity data…';
      }
      const mboState = state.heatmap.status?.mbo?.state ?? state.mbo.status?.state;
      els.chartEmptySub.textContent =
        error ||
        (loading
          ? 'Loading recorded order-book history and subscribing to live liquidity'
          : mboState === 'unavailable'
            ? 'MBO is unavailable and no aggregated L2 book is synced yet'
            : 'Waiting for a synced MBO or L2 order book');
    }
    updateModeStatus();
    return;
  }
  const hasBars = state.sortedTimes.length > 0;
  els.chartEmpty.hidden = hasBars;
  if (!hasBars) {
    if (els.chartEmptyTitle) els.chartEmptyTitle.textContent = 'Waiting for live ticks…';
    if (state.providerStatus && state.providerStatus.state === 'live') {
      els.chartEmptySub.textContent = 'Live feed connected — waiting for trades';
    } else if (state.providerStatus) {
      els.chartEmptySub.textContent = state.providerStatus.detail || 'Connecting to the local feed';
    } else {
      els.chartEmptySub.textContent = 'Connecting to the local feed';
    }
  }
  updateModeStatus();
}

function updateModeStatus() {
  if (!els.modeStatus) return;
  if (state.mode === 'footprint') {
    const status = state.footprint.status;
    if (state.footprint.loading) {
      els.modeStatus.textContent = 'Loading rotation footprint…';
    } else if (state.footprint.error) {
      els.modeStatus.textContent = `Error: ${state.footprint.error}`;
    } else if (status) {
      const parts = [];
      parts.push(
        status.state === 'live-only'
          ? 'live only'
          : status.state === 'partial'
            ? 'partial history'
            : status.state === 'error'
              ? status.retrying
                ? 'history replay failed — retrying (live bars now)'
                : 'replay failed (live only)'
              : status.state,
      );
      if (status.coverageFromSec && status.coverageToSec) {
        parts.push(`coverage ${formatCTDateTime(status.coverageFromSec)}–${formatCTDateTime(status.coverageToSec)} CT`);
      }
      parts.push(`${formatVolume(status.tickCount)} ticks`);
      if (Number.isFinite(Number(status.loadMs))) parts.push(`loaded ${(Number(status.loadMs) / 1000).toFixed(1)}s`);
      const mboState = state.mbo.status?.state ?? state.mbo.snapshot?.state;
      if (state.settings.footprint.showMboOverlay !== false && mboState) {
        parts.push(`MBO ${mboState}`);
      }
      els.modeStatus.textContent = parts.join(' · ');
      els.modeStatus.title = status.detail || '';
    } else {
      els.modeStatus.textContent = '';
      els.modeStatus.title = '';
    }
    return;
  }
  if (state.mode === 'tpo') {
    if (state.tpo.loading) els.modeStatus.textContent = 'Loading TPO minutes…';
    else if (state.tpo.error) els.modeStatus.textContent = `Error: ${state.tpo.error}`;
    else if (state.tpo.profiles.length) {
      els.modeStatus.textContent = `${state.tpo.profiles.length} session${state.tpo.profiles.length === 1 ? '' : 's'} · ${state.settings.tpo.bracketMinutes}m · ${state.settings.tpo.letterTicks} tick${state.settings.tpo.letterTicks === 1 ? '' : 's'}/row`;
    } else {
      els.modeStatus.textContent = '';
    }
    return;
  }
  if (state.mode === 'heatmap') {
    if (state.heatmap.loading) {
      els.modeStatus.textContent = 'Loading heatmap history…';
      return;
    }
    if (state.heatmap.error) {
      els.modeStatus.textContent = `Error: ${state.heatmap.error}`;
      return;
    }
    if (!state.heatmap.bucketsByTime.size) {
      els.modeStatus.textContent = '';
      els.modeStatus.title = '';
      return;
    }
    const buckets = [...state.heatmap.bucketsByTime.values()].sort((a, b) => a.timeMs - b.timeMs);
    const oldest = buckets[0];
    const newest = buckets[buckets.length - 1];
    const source = newest?.source === 'l2' ? 'L2 fallback' : 'MBO';
    const parts = [source];
    if (newest) {
      const start = formatCT(oldest.timeMs / 1000, true);
      const end = formatCT((newest.timeMs + (newest.durationMs || 250)) / 1000, true);
      parts.push(`${start}–${end} CT`);
      parts.push(`${buckets.length} cols`);
    }
    const persistence = state.heatmap.status?.persistence;
    if (persistence?.enabled) parts.push(`history ${Number(persistence.totalBytes || 0) > 0 ? 'persisted' : 'on'}`);
    if (state.heatmap.historyLoading) parts.push('loading older…');
    const mboState = state.heatmap.status?.mbo?.state ?? state.mbo.status?.state;
    if (mboState && mboState !== 'synced') parts.push(`MBO ${mboState}`);
    if (source === 'L2 fallback') parts.push('inferred markers off');
    els.modeStatus.textContent = parts.join(' · ');
    els.modeStatus.title =
      'Heatmap history is recorded locally from live MBO/L2 data; Rithmic does not provide historical order-book replay.';
    return;
  }
  els.modeStatus.textContent = '';
}

function updateSessionBadge() {
  let epochSec = null;
  if (state.lastTrade && Number.isFinite(Number(state.lastTrade.eventTimeMs))) {
    epochSec = Number(state.lastTrade.eventTimeMs) / 1000;
  } else if (state.sortedTimes.length > 0) {
    epochSec = state.sortedTimes[state.sortedTimes.length - 1];
  } else if (Number.isFinite(Number(state.serverTime))) {
    epochSec = Number(state.serverTime) / 1000;
  }
  const session = sessionForEpoch(epochSec);
  els.sessionBadge.className = `session-badge session-${session.key}`;
  els.sessionBadge.textContent = session.label;
}

function updateLastBar() {
  const precision = precisionFor();
  if (state.sortedTimes.length > 0) {
    const latest = state.barsByTime.get(state.sortedTimes[state.sortedTimes.length - 1]);
    if (latest) {
      els.lastBar.textContent =
        `${formatCT(latest.time, false)} CT  ` +
        `O ${formatPriceValue(latest.open, precision)}  ` +
        `H ${formatPriceValue(latest.high, precision)}  ` +
        `L ${formatPriceValue(latest.low, precision)}  ` +
        `C ${formatPriceValue(latest.close, precision)}  ` +
        `V ${formatVolume(latest.volume)}`;
      return;
    }
  }
  if (state.lastTrade) {
    const trade = state.lastTrade;
    els.lastBar.textContent =
      `${formatCT(Number(trade.eventTimeMs) / 1000, true)} CT  ` +
      `LAST ${formatPriceValue(trade.price, precision)} × ${formatVolume(trade.size)}`;
    return;
  }
  els.lastBar.textContent = '—';
}

function currentQuoteView() {
  const firstTime = state.sortedTimes.length ? state.sortedTimes[0] : undefined;
  const lastTime = state.sortedTimes.length ? state.sortedTimes[state.sortedTimes.length - 1] : undefined;
  const firstOpen = firstTime !== undefined ? state.barsByTime.get(firstTime)?.open : undefined;
  const lastBarClose = lastTime !== undefined ? state.barsByTime.get(lastTime)?.close : undefined;
  return buildQuoteView({
    lastTrade: state.lastTrade,
    quote: state.quote,
    instrument: state.instrument,
    firstOpen,
    lastBarClose,
  });
}

function updatePriceLine() {
  const view = currentQuoteView();
  const price = view.lastPrice;
  if (price === null || !Number.isFinite(Number(price))) {
    if (lastPriceLine) {
      candleSeries.removePriceLine(lastPriceLine);
      lastPriceLine = null;
    }
    return;
  }
  if (!lastPriceLine) {
    lastPriceLine = candleSeries.createPriceLine({
      price: Number(price),
      color: COLORS.amber,
      lineWidth: 1,
      lineStyle: LightweightCharts.LineStyle.Dotted,
      axisLabelVisible: false,
      title: '',
    });
  } else {
    lastPriceLine.applyOptions({ price: Number(price) });
  }
}

function removeVpocLine() {
  if (vpocLine) {
    candleSeries.removePriceLine(vpocLine);
    vpocLine = null;
    vpocLinePrice = null;
    vpocLineTitle = null;
  }
}

function applyValueArea() {
  if (state.mode !== 'candle') return;
  const va = state.valueArea;
  if (!va || va.vpoc === null || va.vpoc === undefined || !Number.isFinite(Number(va.vpoc))) {
    removeVpocLine();
  } else {
    const price = Number(va.vpoc);
    const title = va.complete === false ? 'VPOC (partial)' : 'VPOC';
    if (!vpocLine) {
      vpocLine = candleSeries.createPriceLine({
        price,
        color: VPOC_COLOR,
        lineWidth: 2,
        lineStyle: LightweightCharts.LineStyle.Solid,
        lineVisible: false,
        axisLabelVisible: true,
        title,
      });
      vpocLinePrice = price;
      vpocLineTitle = title;
    } else if (vpocLinePrice !== price || vpocLineTitle !== title) {
      vpocLine.applyOptions({ price, title });
      vpocLinePrice = price;
      vpocLineTitle = title;
    }
  }
  applyVpocSteps();
  scheduleValueAreaLabels();
}

function vpocStepDataEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].time !== b[i].time || a[i].value !== b[i].value) return false;
  }
  return true;
}

function activeSessionProfile() {
  const profiles = Array.isArray(state.sessionProfiles) ? state.sessionProfiles : [];
  return profiles.find((profile) => profile && profile.active) ?? null;
}

function applyVpocSteps() {
  if (state.mode !== 'candle') return;
  const active = activeSessionProfile();
  const va = state.valueArea;
  const source =
    active && Array.isArray(active.vpocHistory)
      ? active
      : va && va.vpoc !== null && va.vpoc !== undefined
        ? va
        : null;
  const data = source
    ? buildVpocStepSeries({
        history: source.vpocHistory,
        barTimes: state.sortedTimes,
        barPeriodSec: state.barPeriod,
        sessionStartMs: source.sessionStartMs,
        sessionEndMs: source.sessionEndMs,
      })
    : [];
  if (vpocStepDataEqual(data, lastVpocStepData)) return;
  lastVpocStepData = data;
}

function scheduleValueAreaLabels() {
  if (state.mode !== 'candle') return;
  if (valueAreaLabelRaf) return;
  valueAreaLabelRaf = window.requestAnimationFrame(() => {
    valueAreaLabelRaf = 0;
    if (state.mode !== 'candle') return;
    updateValueAreaLabels();
    drawProfileOverlay();
  });
}

function describeSessionLevels(name, session) {
  if (!session || typeof session !== 'object') return '';
  const parts = [name];
  if (session.sessionDate) parts.push(session.sessionDate);
  if (
    Number.isFinite(Number(session.sessionStartMs)) &&
    Number.isFinite(Number(session.sessionEndMs))
  ) {
    parts.push(
      `${formatCT(Number(session.sessionStartMs) / 1000, false)}–${formatCT(Number(session.sessionEndMs) / 1000, false)} CT`,
    );
  }
  if (session.complete === false) parts.push('partial session');
  if (session.source) parts.push(`source: ${session.source}`);
  return parts.join(' · ');
}

function describeFullVwapLevels(full) {
  if (!full || typeof full !== 'object') return '';
  const parts = ['Full session 17:00–16:00 CT'];
  if (full.sessionDate) parts.push(full.sessionDate);
  if (full.complete === false) parts.push('partial session');
  if (full.source) parts.push(`source: ${full.source}`);
  return parts.join(' · ');
}

function updateValueAreaLabels() {
  if (state.mode !== 'candle') return;
  if (!els.vaLabels || !candleSeries) return;
  const va = state.valueArea;
  const previous = state.previousValueArea;
  const sessionLevels = state.sessionLevels;
  const hasSessionLabels = Boolean(
    sessionLevels && (sessionLevels.eth || sessionLevels.rth || sessionLevels.fullVwap),
  );
  if (!va && !previous && !hasSessionLabels) {
    els.vaLabels.replaceChildren();
    return;
  }
  const height = els.chart.clientHeight;
  if (!height) return;
  const precision = precisionFor();
  const scaleWidth =
    typeof chart.priceScale('right').width === 'function' ? chart.priceScale('right').width() : 64;
  const nodes = [];

  // Short current-VPOC extension from the latest developing-VPOC point to the
  // right price scale (the built-in price line only supplies the axis label).
  if (va && lastVpocStepData.length > 0) {
    const lastStep = lastVpocStepData[lastVpocStepData.length - 1];
    const yVpoc = candleSeries.priceToCoordinate(Number(lastStep.value));
    const xStart = chart.timeScale().timeToCoordinate(lastStep.time);
    const segment = planVpocExtension({
      y: yVpoc,
      xStart,
      width: els.chart.clientWidth,
      scaleWidth,
      height,
    });
    if (segment) {
      const line = document.createElement('div');
      line.className = 'vpoc-ext';
      line.style.left = `${segment.left}px`;
      line.style.top = `${segment.top}px`;
      line.style.width = `${segment.width}px`;
      nodes.push(line);
    }
  }

  const currentPrice = (price) =>
    price !== null && price !== undefined && Number.isFinite(Number(price))
      ? candleSeries.priceToCoordinate(Number(price))
      : null;
  const yVah = va ? currentPrice(va.vah) : null;
  const yVal = va ? currentPrice(va.val) : null;
  const yPrevious = previous
    ? {
        vpoc: currentPrice(previous.vpoc),
        vah: currentPrice(previous.vah),
        val: currentPrice(previous.val),
      }
    : null;
  const valueAreaLayouts = planValueAreaOverlayLabels({
    vah: va?.vah ?? null,
    val: va?.val ?? null,
    yVah,
    yVal,
    previous,
    yPrevious,
    height,
    precision,
    partial: va?.complete === false,
  });
  const sessionLayouts = planSessionLevelLabels({
    eth: sessionLevels?.eth ?? null,
    rth: sessionLevels?.rth ?? null,
    fullVwap: sessionLevels?.fullVwap ?? null,
    priceToY: currentPrice,
    height,
    precision,
  });
  const layouts = layoutLabelEntries([...valueAreaLayouts, ...sessionLayouts], height, 14, 4);
  const currentTitle = describeValueArea(va);
  const previousTitle = describePreviousValueArea(previous);
  const ethTitle = describeSessionLevels('ETH session', sessionLevels?.eth);
  const rthTitle = describeSessionLevels('RTH session', sessionLevels?.rth);
  const fullVwapTitle = describeFullVwapLevels(sessionLevels?.fullVwap);
  const touched = state.rthStudy?.touched ?? null;
  for (const item of layouts) {
    const div = document.createElement('div');
    const hitKey = chartLabelHitKey(item.kind);
    const hit = Boolean(hitKey && touched && touched[hitKey]);
    div.className = `va-label va-${item.kind}${item.group ? ` session-${item.group}` : ''}${hit ? ' level-hit' : ''}`;
    div.textContent = item.text;
    div.style.top = `${item.y}px`;
    div.style.right = `${Math.max(56, scaleWidth + 10)}px`;
    let title = currentTitle;
    if (item.kind.startsWith('prev-')) title = previousTitle;
    else if (item.kind.startsWith('eth-') || item.kind === 'onvpoc') title = ethTitle;
    else if (item.kind === 'full-vwap') title = fullVwapTitle;
    else if (item.kind.startsWith('rth-')) title = rthTitle;
    else if (item.kind === 'ibh' || item.kind === 'ibl' || item.kind.startsWith('ib-2x')) {
      title = [rthTitle, 'Initial Balance 08:30–09:30 CT'].filter(Boolean).join(' · ');
    }
    if (hit) title = [title, 'Hit during RTH'].filter(Boolean).join(' · ');
    if (title) div.title = title;
    nodes.push(div);
  }
  els.vaLabels.replaceChildren(...nodes);
}

function sessionBarRange(sessionStartMs, sessionEndMs) {
  const startSec = Math.floor(Number(sessionStartMs) / 1000);
  const endSec = Math.floor(Number(sessionEndMs) / 1000);
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return null;
  const times = state.sortedTimes;
  if (!Array.isArray(times) || times.length === 0) return null;
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < startSec) lo = mid + 1;
    else hi = mid;
  }
  let firstTime = null;
  let lastTime = null;
  for (let i = lo; i < times.length && times[i] < endSec; i += 1) {
    if (firstTime === null) firstTime = times[i];
    lastTime = times[i];
  }
  if (firstTime === null || lastTime === null) return null;
  const firstX = chart.timeScale().timeToCoordinate(firstTime);
  const lastX = chart.timeScale().timeToCoordinate(lastTime);
  if (
    firstX === null ||
    lastX === null ||
    !Number.isFinite(firstX) ||
    !Number.isFinite(lastX)
  ) {
    return null;
  }
  return { firstTime, lastTime, firstX, lastX };
}

function drawVpocStepLine(ctx, points, color, lineWidth, plotRight, height) {
  if (!Array.isArray(points) || points.length === 0) return;
  const coords = [];
  for (const point of points) {
    const x = chart.timeScale().timeToCoordinate(point.time);
    const y = candleSeries.priceToCoordinate(Number(point.value));
    if (
      x === null ||
      y === null ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      continue;
    }
    coords.push({ x, y });
  }
  if (coords.length === 0) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, plotRight, height);
  ctx.clip();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'miter';
  ctx.beginPath();
  ctx.moveTo(coords[0].x, coords[0].y);
  for (let i = 1; i < coords.length; i += 1) {
    const prev = coords[i - 1];
    const cur = coords[i];
    if (cur.x === prev.x) {
      ctx.lineTo(cur.x, cur.y);
    } else {
      ctx.lineTo(cur.x, prev.y);
      ctx.lineTo(cur.x, cur.y);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function drawPolyline(ctx, points, color, lineWidth, plotRight, height) {
  if (!Array.isArray(points) || points.length === 0) return;
  const coords = [];
  for (const point of points) {
    const x = chart.timeScale().timeToCoordinate(point.time);
    const y = candleSeries.priceToCoordinate(Number(point.value));
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    coords.push({ x, y });
  }
  if (coords.length === 0) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, plotRight, height);
  ctx.clip();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(coords[0].x, coords[0].y);
  for (let i = 1; i < coords.length; i += 1) {
    ctx.lineTo(coords[i].x, coords[i].y);
  }
  ctx.stroke();
  ctx.restore();
}

function drawSessionBands(ctx, plotRight, height) {
  const times = state.sortedTimes;
  const bands = sessionBandsFromTimes(times);
  if (bands.length === 0) return;
  const timeScale = chart.timeScale();
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, plotRight, height);
  ctx.clip();
  for (const band of bands) {
    if (band.kind !== 'eth' && band.kind !== 'rth') continue;
    const xFirst = timeScale.timeToCoordinate(band.firstTime);
    const xLast = timeScale.timeToCoordinate(band.lastTime);
    if (!Number.isFinite(xFirst) || !Number.isFinite(xLast)) continue;
    let stepBefore = null;
    let stepAfter = null;
    if (band.startIndex > 0) {
      const prevX = timeScale.timeToCoordinate(times[band.startIndex - 1]);
      if (Number.isFinite(prevX)) stepBefore = xFirst - prevX;
    }
    if (band.endIndex + 1 < times.length) {
      const nextX = timeScale.timeToCoordinate(times[band.endIndex + 1]);
      if (Number.isFinite(nextX)) stepAfter = nextX - xLast;
    }
    const fallback = 6;
    const before = Math.max(1, Math.min(40, stepBefore ?? stepAfter ?? fallback));
    const after = Math.max(1, Math.min(40, stepAfter ?? before));
    const left = xFirst - before / 2;
    const right = xLast + after / 2;
    if (right < 0 || left > plotRight) continue;
    const fillLeft = Math.max(0, Math.min(plotRight, left));
    const fillRight = Math.max(0, Math.min(plotRight, right));
    const bandWidth = fillRight - fillLeft;
    if (bandWidth <= 0) continue;
    const isRth = band.kind === 'rth';
    ctx.fillStyle = isRth ? 'rgba(126, 231, 135, 0.045)' : 'rgba(157, 123, 255, 0.055)';
    ctx.fillRect(fillLeft, 0, bandWidth, height);
    if (left >= 0 && left <= plotRight) {
      ctx.save();
      ctx.strokeStyle = isRth ? 'rgba(126, 231, 135, 0.22)' : 'rgba(157, 123, 255, 0.24)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(Math.round(left) + 0.5, 0);
      ctx.lineTo(Math.round(left) + 0.5, height);
      ctx.stroke();
      ctx.restore();
    }
    if (bandWidth >= 44) {
      ctx.fillStyle = isRth ? 'rgba(126, 231, 135, 0.40)' : 'rgba(201, 160, 255, 0.40)';
      ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const textX = Math.max(fillLeft + 4, 4);
      if (textX + 28 < fillRight) ctx.fillText(isRth ? 'RTH' : 'ETH', textX, 18);
    }
  }
  ctx.restore();
}

function drawRthVwapLines(ctx, plotRight, height) {
  const series = Array.isArray(state.sessionLevels?.rthVwapSeries)
    ? state.sessionLevels.rthVwapSeries
    : [];
  for (const entry of series) {
    if (!entry || !Array.isArray(entry.points) || entry.points.length === 0) continue;
    const data = buildVwapSeries({
      points: entry.points,
      barTimes: state.sortedTimes,
      barPeriodSec: state.barPeriod,
      sessionStartMs: entry.sessionStartMs,
      sessionEndMs: entry.sessionEndMs,
    });
    if (data.length === 0) continue;
    drawPolyline(
      ctx,
      data,
      entry.active ? 'rgba(255, 255, 255, 0.96)' : 'rgba(255, 255, 255, 0.68)',
      entry.active ? 2 : 1.5,
      plotRight,
      height,
    );
  }
}

function drawProfileOverlay() {
  if (state.mode !== 'candle') return;
  const canvas = els.profileCanvas;
  if (!canvas || !chart || !candleSeries) return;
  const width = els.chart.clientWidth;
  const height = els.chart.clientHeight;
  if (!width || !height) return;
  const dpr = window.devicePixelRatio || 1;
  const pixelWidth = Math.max(1, Math.round(width * dpr));
  const pixelHeight = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const scaleWidth =
    typeof chart.priceScale('right').width === 'function' ? chart.priceScale('right').width() : 64;
  const plotRight = Math.max(0, width - scaleWidth);
  if (plotRight <= 0) return;

  // Faint ETH/RTH session bands and separators under the chart overlays.
  drawSessionBands(ctx, plotRight, height);

  // Prior-session final VAH/VAL/VPOC dashed references, confined to the prior session range.
  const previous = state.previousValueArea;
  if (previous && typeof previous === 'object') {
    const range = sessionBarRange(previous.sessionStartMs, previous.sessionEndMs);
    if (range) {
      const left = Math.max(0, Math.min(range.firstX, range.lastX));
      const right = Math.min(plotRight, Math.max(range.firstX, range.lastX));
      if (right > left) {
        const drawPreviousLine = (price, color) => {
          if (price === null || price === undefined || !Number.isFinite(Number(price))) return;
          const y = candleSeries.priceToCoordinate(Number(price));
          if (y === null || !Number.isFinite(y) || y < -2 || y > height + 2) return;
          ctx.save();
          ctx.strokeStyle = color;
          ctx.lineWidth = 1;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(left, Math.round(y) + 0.5);
          ctx.lineTo(right, Math.round(y) + 0.5);
          ctx.stroke();
          ctx.restore();
        };
        drawPreviousLine(previous.val, 'rgba(122, 162, 255, 0.55)');
        drawPreviousLine(previous.vah, 'rgba(122, 162, 255, 0.55)');
        drawPreviousLine(previous.vpoc, 'rgba(255, 212, 0, 0.5)');
      }
    }
  }

  let profiles = (Array.isArray(state.sessionProfiles) ? state.sessionProfiles : []).filter(
    (profile) => profile && Array.isArray(profile.levels) && profile.levels.length > 0,
  );
  if (profiles.length === 0 && state.valueArea && Array.isArray(state.valueAreaLevels) && state.valueAreaLevels.length > 0) {
    profiles = [
      {
        ...state.valueArea,
        active: true,
        previous: false,
        levels: state.valueAreaLevels,
      },
    ];
  }
  const tickSize =
    Number.isFinite(Number(state.instrument?.tickSize)) && Number(state.instrument.tickSize) > 0
      ? Number(state.instrument.tickSize)
      : 0.01;
  let tickHeight = 2;
  outer: for (const profile of profiles) {
    for (const level of profile.levels) {
      if (!level) continue;
      const price = Number(level.price);
      if (!Number.isFinite(price) || price <= 0) continue;
      const firstY = candleSeries.priceToCoordinate(price);
      const lowerY = candleSeries.priceToCoordinate(price - tickSize);
      if (
        firstY !== null &&
        lowerY !== null &&
        Number.isFinite(firstY) &&
        Number.isFinite(lowerY) &&
        Math.abs(firstY - lowerY) > 0
      ) {
        tickHeight = Math.abs(firstY - lowerY);
      }
      break outer;
    }
  }
  const barHeight =
    tickHeight >= 2 ? Math.max(1, Math.min(26, tickHeight * 0.78)) : Math.max(1, tickHeight - 0.15);
  const maxBarWidth = Math.max(32, Math.min(100, plotRight * 0.11));
  const epsilon = tickSize / 2;

  // Volume-profile histograms anchored at each session's start (bars extend right).
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, plotRight, height);
  ctx.clip();
  for (const profile of profiles) {
    const range = sessionBarRange(profile.sessionStartMs, profile.sessionEndMs);
    if (!range) continue;
    const anchorX = range.firstX;
    if (anchorX > plotRight || anchorX + maxBarWidth < 0) continue;

    const valid = [];
    let maxVolume = 0;
    for (const level of profile.levels) {
      if (!level) continue;
      const price = Number(level.price);
      const volume = Number(level.volume);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(volume) || volume <= 0) continue;
      valid.push({ price, volume });
      if (volume > maxVolume) maxVolume = volume;
    }
    if (valid.length === 0 || maxVolume <= 0) continue;

    const vpoc = Number(profile.vpoc);
    const vah = Number(profile.vah);
    const val = Number(profile.val);
    const active = Boolean(profile.active);
    for (const level of valid) {
      const y = candleSeries.priceToCoordinate(level.price);
      if (y === null || !Number.isFinite(y) || y + barHeight < 0 || y - barHeight > height) continue;
      const barWidth = Math.max(1, (level.volume / maxVolume) * maxBarWidth);
      const inValueArea =
        Number.isFinite(vah) &&
        Number.isFinite(val) &&
        level.price >= val - epsilon &&
        level.price <= vah + epsilon;
      const isVpoc = Number.isFinite(vpoc) && Math.abs(level.price - vpoc) < epsilon;
      ctx.fillStyle = isVpoc
        ? `rgba(255, 212, 0, ${active ? 0.60 : 0.45})`
        : inValueArea
          ? `rgba(255, 212, 0, ${active ? 0.34 : 0.22})`
          : `rgba(157, 123, 255, ${active ? 0.24 : 0.16})`;
      ctx.fillRect(anchorX, y - barHeight / 2, barWidth, barHeight);
    }
  }
  ctx.restore();

  // White RTH VWAP line for every loaded RTH session (active session brightest).
  drawRthVwapLines(ctx, plotRight, height);

  if (profiles.length === 0) return;

  // Developing VPOC step line for every session (current + previous + older history).
  for (const profile of profiles) {
    const data = buildVpocStepSeries({
      history: profile.vpocHistory,
      barTimes: state.sortedTimes,
      barPeriodSec: state.barPeriod,
      sessionStartMs: profile.sessionStartMs,
      sessionEndMs: profile.sessionEndMs,
    });
    drawVpocStepLine(
      ctx,
      data,
      profile.active ? VPOC_COLOR : 'rgba(255, 212, 0, 0.68)',
      profile.active ? 2 : 1.5,
      plotRight,
      height,
    );
  }
}

function renderQuoteAndStatus() {
  const view = currentQuoteView();
  els.qLast.textContent = view.last;
  els.qLast.className = `quote-value primary ${view.lastClass}`.trim();
  els.qChange.textContent = view.changeText;
  els.qChange.className = `quote-sub ${view.changeClass}`.trim();
  els.qBid.textContent = view.bid;
  els.qBidSize.textContent = view.bidSize;
  els.qAsk.textContent = view.ask;
  els.qAskSize.textContent = view.askSize;
  els.qSpread.textContent = view.spread;
  els.qSpreadTicks.textContent = view.spreadTicks;
  els.qVolume.textContent = view.volume;
  els.qVwap.textContent = view.vwap;

  const mapped = mapStatus({ wsConnected: state.wsConnected, status: state.providerStatus });
  els.status.textContent = mapped.label;
  els.statusBox.className = `status-box ${mapped.className}`;
  els.statusBox.title = mapped.detail;
  if (mapped.banner) {
    els.staleBanner.textContent = mapped.banner;
    els.staleBanner.className = `stale-banner banner-${mapped.bannerKind === 'ok' ? 'muted' : mapped.bannerKind}`;
    els.staleBanner.hidden = false;
  } else {
    els.staleBanner.hidden = true;
  }
  updateOverlays();
  updateFeedMeta();
}

function formatTickAge(ageMs) {
  if (!Number.isFinite(ageMs) || ageMs < 0) return null;
  if (ageMs < 1000) return 'just now';
  const sec = Math.floor(ageMs / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

function updateFeedMeta() {
  let lastAt = null;
  if (state.providerStatus && Number.isFinite(Number(state.providerStatus.lastTradeAt))) {
    lastAt = Number(state.providerStatus.lastTradeAt);
  } else if (state.lastTrade && state.lastTrade.isSnapshot && Number.isFinite(Number(state.providerStatus?.lastMessageAt))) {
    lastAt = Number(state.providerStatus.lastMessageAt);
  }
  if (lastAt === null) {
    els.feedMeta.textContent = state.lastTrade ? 'snapshot seed' : 'no ticks yet';
    return;
  }
  const age = formatTickAge(Date.now() - lastAt);
  els.feedMeta.textContent = age ? `last tick ${age}` : 'last tick —';
}

function sendWs(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try {
      state.ws.send(JSON.stringify(payload));
    } catch {
      // Reconnect handler will resubscribe.
    }
  }
}

function showModeTooltip(text) {
  if (!text) {
    els.tooltip.hidden = true;
    els.tooltip.textContent = '';
    return;
  }
  els.tooltip.textContent = text;
  els.tooltip.hidden = false;
}

function scheduleModeRender() {
  if (modeRenderRaf) return;
  modeRenderRaf = window.requestAnimationFrame(() => {
    modeRenderRaf = 0;
    if (state.mode === 'footprint' && footprintRenderer) footprintRenderer.render();
    else if (state.mode === 'tpo' && tpoRenderer) tpoRenderer.render();
    else if (state.mode === 'heatmap' && heatmapRenderer) heatmapRenderer.render();
  });
}

function activeSessionKeyFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const profiles = Array.isArray(payload.sessionProfiles) ? payload.sessionProfiles : [];
  const active = profiles.find((profile) => profile && profile.active);
  if (active?.sessionKey) return active.sessionKey;
  const va = payload.valueArea;
  if (va && va.sessionKind && va.sessionDate) return `${va.sessionKind}:${va.sessionDate}`;
  return null;
}

function footprintConfigKey() {
  const fp = state.settings.footprint;
  return `${fp.source}:${fp.rotationTicks}:${fp.rotationMode}:${fp.minLegTicks}:${fp.retracePct}:${fp.historySessions}`;
}

function footprintSubscribePayload() {
  const fp = state.settings.footprint;
  return {
    rotationTicks: fp.rotationTicks,
    rotationMode: fp.rotationMode,
    minLegTicks: fp.minLegTicks,
    retracePct: fp.retracePct,
    source: fp.source,
  };
}

function footprintMessageMatches(message) {
  const fp = state.settings.footprint;
  return (
    Number(message.rotationTicks) === fp.rotationTicks &&
    message.rotationMode === fp.rotationMode &&
    Number(message.minLegTicks) === fp.minLegTicks &&
    Number(message.retracePct) === fp.retracePct &&
    message.source === fp.source
  );
}

function scheduleFootprintMboRepaint() {
  if (state.footprint.mboActivityTimer) return;
  state.footprint.mboActivityTimer = window.setTimeout(() => {
    state.footprint.mboActivityTimer = 0;
    state.footprint.mboIndex = buildMboActivityIndex(state.footprint.mboBuckets);
    if (state.mode === 'footprint' && footprintRenderer) {
      footprintRenderer.setMboActivity(state.footprint.mboIndex);
    }
    updateModeStatus();
  }, 180);
}

async function loadFootprintMboActivity(bars) {
  if (!Array.isArray(bars) || bars.length === 0) return;
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const bar of bars) {
    if (Number.isFinite(Number(bar?.startTimeMs))) minMs = Math.min(minMs, Number(bar.startTimeMs));
    if (Number.isFinite(Number(bar?.endTimeMs))) maxMs = Math.max(maxMs, Number(bar.endTimeMs));
  }
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) return;
  const fromSec = Math.floor(minMs / 1000);
  const toSec = Math.ceil(maxMs / 1000);
  const token = ++state.footprint.mboActivityRequestId;
  try {
    const response = await fetch(
      `/api/mbo-activity?fromSec=${encodeURIComponent(fromSec)}&toSec=${encodeURIComponent(toSec)}`,
      { cache: 'no-store' },
    );
    if (!response.ok) return;
    const data = await response.json().catch(() => ({}));
    if (token !== state.footprint.mboActivityRequestId) return;
    const buckets = Array.isArray(data.buckets) ? data.buckets : [];
    if (data.mbo) state.mbo.status = data.mbo;
    if (buckets.length === 0) {
      updateModeStatus();
      return;
    }
    mergeMboActivityBuckets(state.footprint.mboBuckets, buckets);
    state.footprint.mboIndex = buildMboActivityIndex(state.footprint.mboBuckets);
    if (state.mode === 'footprint' && footprintRenderer) {
      footprintRenderer.setMboActivity(state.footprint.mboIndex);
    }
    updateModeStatus();
  } catch {
    // MBO overlay is optional; footprint bars remain usable without it.
  }
}

async function loadFootprintData() {
  if (!footprintRenderer) return;
  if (!state.instrument) {
    state.footprint.loading = true;
    updateOverlays();
    return;
  }
  const fp = state.settings.footprint;
  const configKey = footprintConfigKey();
  const token = ++state.footprint.requestId;
  state.footprint.loading = true;
  state.footprint.error = null;
  if (state.footprint.configKey !== configKey) {
    state.footprint.bars = [];
    state.footprint.status = null;
    state.footprint.configKey = configKey;
    footprintRenderer.setData({
      bars: [],
      instrument: state.instrument,
      settings: state.settings,
      status: { state: 'loading' },
      mboIndex: state.footprint.mboIndex,
    });
  }
  updateOverlays();
  sendWs({ type: 'footprint-subscribe', ...footprintSubscribePayload() });
  try {
    const url = `/api/footprint-bars?rotationTicks=${encodeURIComponent(fp.rotationTicks)}&rotationMode=${encodeURIComponent(fp.rotationMode)}&minLegTicks=${encodeURIComponent(fp.minLegTicks)}&retracePct=${encodeURIComponent(fp.retracePct)}&source=${encodeURIComponent(fp.source)}&sessions=${encodeURIComponent(fp.historySessions)}`;
    const response = await fetch(url, { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (token !== state.footprint.requestId) return;
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    state.footprint.loading = false;
    state.footprint.error = null;
    state.footprint.status = data.status ?? null;
    state.footprint.configKey = footprintConfigKey();
    state.footprint.bars = Array.isArray(data.bars) ? data.bars : [];
    footprintRenderer.setData({
      bars: state.footprint.bars,
      instrument: state.instrument,
      settings: state.settings,
      status: state.footprint.status,
      mboIndex: state.footprint.mboIndex,
    });
    updateOverlays();
    applyBarPeriodNote();
    void loadFootprintMboActivity(state.footprint.bars);
  } catch (error) {
    if (token !== state.footprint.requestId) return;
    state.footprint.loading = false;
    state.footprint.error = error instanceof Error ? error.message : String(error);
    state.footprint.bars = [];
    footprintRenderer.setData({
      bars: [],
      instrument: state.instrument,
      settings: state.settings,
      status: { state: 'error', detail: state.footprint.error },
      mboIndex: state.footprint.mboIndex,
    });
    updateOverlays();
  }
}

async function loadTpoData() {
  if (!tpoRenderer) return;
  if (!state.instrument) {
    state.tpo.loading = true;
    updateOverlays();
    return;
  }
  const token = ++state.tpo.requestId;
  state.tpo.loading = true;
  state.tpo.error = null;
  updateOverlays();
  sendWs({ type: 'tpo-subscribe' });
  try {
    const response = await fetch('/api/footprint-minutes', { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (token !== state.tpo.requestId) return;
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    const map = new Map();
    for (const minute of Array.isArray(data.minutes) ? data.minutes : []) {
      if (minute && Number.isFinite(Number(minute.time))) {
        map.set(Math.floor(Number(minute.time)), minute);
      }
    }
    state.tpo.minutesByTime = map;
    state.tpo.loading = false;
    state.tpo.error = null;
    recomputeTpoProfiles();
  } catch (error) {
    if (token !== state.tpo.requestId) return;
    state.tpo.loading = false;
    state.tpo.error = error instanceof Error ? error.message : String(error);
    state.tpo.profiles = [];
    tpoRenderer.setData({
      profiles: [],
      instrument: state.instrument,
      settings: state.settings,
      status: { loading: false, error: state.tpo.error },
    });
    updateOverlays();
  }
}

function updateTpoLivePrice() {
  if (state.mode !== 'tpo' || !tpoRenderer) return;
  const view = currentQuoteView();
  tpoRenderer.setLivePrice(view.lastPrice, state.lastTrade?.eventTimeMs ?? null);
}

function recomputeTpoProfiles() {
  if (!tpoRenderer) return;
  const minutes = [...state.tpo.minutesByTime.values()].sort((a, b) => a.time - b.time);
  const profiles = state.instrument
    ? buildTpoProfiles(minutes, state.instrument, state.settings.tpo)
    : [];
  state.tpo.profiles = profiles;
  tpoRenderer.setData({
    profiles,
    instrument: state.instrument,
    settings: state.settings,
    status: { loading: state.tpo.loading, error: state.tpo.error },
  });
  updateTpoLivePrice();
  updateOverlays();
  applyBarPeriodNote();
}

function scheduleTpoRecompute() {
  if (state.mode !== 'tpo') return;
  if (state.tpo.renderTimer) return;
  state.tpo.renderTimer = window.setTimeout(() => {
    state.tpo.renderTimer = 0;
    if (state.mode !== 'tpo') return;
    recomputeTpoProfiles();
  }, 60);
}

// ---------- Heatmap mode ----------

function heatmapHistoryMs() {
  const minutes = Number(state.settings.heatmap.historyMinutes) || 15;
  return Math.max(1, Math.min(30, Math.round(minutes))) * 60_000;
}

function sortedHeatmapBuckets() {
  return [...state.heatmap.bucketsByTime.values()].sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * Bound the browser's live buffer so a chart left open for hours does not
 * accumulate every 250 ms bucket forever. Pruning only happens in follow mode;
 * paused history browsing keeps its loaded pages. Dropped buckets remain in
 * server memory/disk and can be paged back with heatmap-history.
 */
function pruneHeatmapClientWindow() {
  if (!heatmapRenderer?.followLive) return false;
  const map = state.heatmap.bucketsByTime;
  if (map.size === 0) return false;
  let newestEndMs = 0;
  for (const bucket of map.values()) {
    const end = Number(bucket.timeMs) + (Number(bucket.durationMs) > 0 ? Number(bucket.durationMs) : 250);
    if (end > newestEndMs) newestEndMs = end;
  }
  // Keep enough data for the current zoomed-out view plus one history-page
  // margin so live updates do not prune history that is still on screen or
  // force older-history page requests every few seconds.
  const viewDurationMs = Number(heatmapRenderer.getViewDurationMs?.()) || 0;
  const marginMs = Math.max(15 * 60_000, heatmapHistoryMs());
  const windowMs = Math.min(
    HEATMAP_MAX_VIEW_MS + marginMs,
    Math.max(heatmapHistoryMs(), 10 * 60_000, viewDurationMs + marginMs),
  );
  const cutoff = newestEndMs - windowMs;
  let pruned = false;
  for (const [timeMs, bucket] of map) {
    const end = Number(bucket.timeMs) + (Number(bucket.durationMs) > 0 ? Number(bucket.durationMs) : 250);
    if (end <= cutoff) {
      map.delete(timeMs);
      pruned = true;
    }
  }
  if (pruned) {
    state.heatmap.hasMore = true;
    heatmapRenderer.setHasMore(true);
  }
  return pruned;
}

/**
 * Compact a tier of live 250 ms / 1 s columns into wider columns (e.g. 1 s or
 * 5 s) once they age out. Only complete, aligned, collision-free windows are
 * replaced so nearby recorded snapshot/history columns are never overwritten.
 */
function compactHeatmapLiveTier(map, targetMs, cutoffMs) {
  const groups = new Map();
  for (const [timeMs, bucket] of map) {
    if (bucket?._live !== true) continue;
    const duration = Number(bucket.durationMs) > 0 ? Number(bucket.durationMs) : 250;
    if (duration >= targetMs) continue;
    if (timeMs + duration > cutoffMs) continue;
    const aligned = Math.floor(timeMs / targetMs) * targetMs;
    const list = groups.get(aligned) ?? [];
    list.push({ timeMs, bucket, duration });
    groups.set(aligned, list);
  }
  let changed = false;
  for (const [aligned, items] of groups) {
    items.sort((a, b) => a.timeMs - b.timeMs);
    let cursor = aligned;
    let contiguous = true;
    for (const item of items) {
      if (Math.abs(item.timeMs - cursor) > 1) {
        contiguous = false;
        break;
      }
      cursor += item.duration;
    }
    if (!contiguous || Math.abs(cursor - (aligned + targetMs)) > 1) continue;
    const existing = map.get(aligned);
    if (existing && !items.some((item) => item.bucket === existing)) continue;
    const source = items.map((item) => item.bucket);
    for (const item of items) map.delete(item.timeMs);
    for (const bucket of aggregateHeatmapBuckets(source, targetMs)) {
      map.set(bucket.timeMs, bucket);
    }
    changed = true;
  }
  return changed;
}

function compactHeatmapClientLiveBuckets() {
  if (!heatmapRenderer?.followLive) return false;
  const map = state.heatmap.bucketsByTime;
  if (map.size === 0) return false;
  let newestEndMs = 0;
  for (const bucket of map.values()) {
    const end = Number(bucket.timeMs) + (Number(bucket.durationMs) > 0 ? Number(bucket.durationMs) : 250);
    if (end > newestEndMs) newestEndMs = end;
  }
  if (
    state.heatmap.lastCompactionNewestEndMs > 0 &&
    newestEndMs - state.heatmap.lastCompactionNewestEndMs < 5000
  ) {
    return false;
  }
  state.heatmap.lastCompactionNewestEndMs = newestEndMs;
  let changed = false;
  if (compactHeatmapLiveTier(map, HEATMAP_MID_TARGET_MS, newestEndMs - HEATMAP_MID_LIVE_MS)) changed = true;
  if (compactHeatmapLiveTier(map, HEATMAP_FINE_TARGET_MS, newestEndMs - HEATMAP_FINE_LIVE_MS)) changed = true;
  return changed;
}

function heatmapRendererStatus(extra = {}) {
  return {
    ...(state.heatmap.status ?? {}),
    loading: state.heatmap.loading,
    error: state.heatmap.error,
    mbo: state.mbo.status ?? state.heatmap.status?.mbo ?? null,
    ...extra,
  };
}

function syncHeatmapControls({ followLive } = {}) {
  const hm = state.settings.heatmap;
  if (els.heatmapBrightness) {
    const brightness = Math.max(25, Math.min(200, Number(hm.brightness) || 100));
    els.heatmapBrightness.value = String(brightness);
    if (els.heatmapBrightnessValue) els.heatmapBrightnessValue.textContent = `${brightness}%`;
  }
  if (els.heatmapLive) {
    const live = followLive ?? heatmapRenderer?.followLive ?? true;
    els.heatmapLive.classList.toggle('heatmap-live-off', !live);
    els.heatmapLive.textContent = live ? 'Live' : 'Go Live';
    els.heatmapLive.title = live ? 'Following the latest liquidity' : 'Jump to the latest liquidity';
  }
}

function updateHeatmapRendererData({ preserveView = false } = {}) {
  if (!heatmapRenderer) return;
  heatmapRenderer.setHasMore(state.heatmap.hasMore);
  heatmapRenderer.setHistoryLoading(state.heatmap.historyLoading);
  heatmapRenderer.setData({
    buckets: sortedHeatmapBuckets(),
    instrument: state.instrument,
    settings: state.settings,
    status: heatmapRendererStatus(),
    preserveView,
  });
  syncHeatmapControls();
}

function applyHeatmapResult(data, { replace = false, preserveView = false } = {}) {
  if (!data || typeof data !== 'object') return;
  const incoming = Array.isArray(data.buckets) ? data.buckets : [];
  if (replace) state.heatmap.bucketsByTime.clear();
  for (const bucket of incoming) {
    if (bucket && Number.isFinite(Number(bucket.timeMs))) {
      state.heatmap.bucketsByTime.set(Number(bucket.timeMs), bucket);
    }
  }
  state.heatmap.status = {
    ...(state.heatmap.status ?? {}),
    source: data.source ?? state.heatmap.status?.source ?? null,
    coverage: data.coverage ?? state.heatmap.status?.coverage ?? null,
    persistence: data.persistence ?? state.heatmap.status?.persistence ?? null,
    bucketMs: data.bucketMs ?? state.heatmap.status?.bucketMs ?? null,
    historyMs: data.historyMs ?? state.heatmap.status?.historyMs ?? null,
    serverTime: data.serverTime ?? state.heatmap.status?.serverTime ?? null,
    ...(data.mbo ? { mbo: data.mbo } : {}),
  };
  if (data.mbo) state.mbo.status = data.mbo;
  state.heatmap.hasMore = data.hasMore === true;
  state.heatmap.loading = false;
  state.heatmap.error = data.error ? String(data.error) : null;
  updateHeatmapRendererData({ preserveView: preserveView && state.heatmap.bucketsByTime.size > 0 });
  updateOverlays();
  applyBarPeriodNote();
}

async function fetchHeatmapRest(token, { replace = false, preserveView = false } = {}) {
  try {
    const response = await fetch(`/api/heatmap?historyMs=${encodeURIComponent(heatmapHistoryMs())}`, { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (token !== state.heatmap.requestId) return;
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    applyHeatmapResult(data, { replace, preserveView });
  } catch (error) {
    if (token !== state.heatmap.requestId) return;
    state.heatmap.loading = false;
    state.heatmap.error = error instanceof Error ? error.message : String(error);
    updateHeatmapRendererData({ preserveView: true });
    updateOverlays();
  }
}

async function loadHeatmapData({ preserveView = false, silent = false } = {}) {
  if (!heatmapRenderer) return;
  if (!state.instrument) {
    state.heatmap.loading = true;
    updateOverlays();
    return;
  }
  const token = ++state.heatmap.requestId;
  if (state.heatmap.loadFallbackTimer) {
    clearTimeout(state.heatmap.loadFallbackTimer);
    state.heatmap.loadFallbackTimer = 0;
  }
  ++state.heatmap.historyRequestId;
  state.heatmap.historyLoading = false;
  state.heatmap.loading = !silent || state.heatmap.bucketsByTime.size === 0;
  state.heatmap.error = null;
  state.heatmap.wsSnapshotReceived = false;
  const key = instrumentKeyFor(state.instrument);
  const instrumentChanged = state.heatmap.instrumentKey !== key;
  if (!preserveView || instrumentChanged) {
    state.heatmap.bucketsByTime.clear();
    state.heatmap.hasMore = false;
    state.heatmap.status = null;
    state.heatmap.instrumentKey = key;
    state.heatmap.lastCompactionNewestEndMs = 0;
  }
  if (!preserveView) {
    heatmapRenderer.setHasMore(false);
    heatmapRenderer.setHistoryLoading(false);
    heatmapRenderer.setData({
      buckets: [],
      instrument: state.instrument,
      settings: state.settings,
      status: heatmapRendererStatus(),
      preserveView: false,
    });
    syncHeatmapControls();
  }
  updateOverlays();
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendWs({ type: 'heatmap-subscribe', historyMs: heatmapHistoryMs() });
    state.heatmap.loadFallbackTimer = window.setTimeout(() => {
      state.heatmap.loadFallbackTimer = 0;
      if (token !== state.heatmap.requestId || state.heatmap.wsSnapshotReceived) return;
      void fetchHeatmapRest(token, {
        replace: state.heatmap.bucketsByTime.size === 0,
        preserveView: state.heatmap.bucketsByTime.size > 0,
      });
    }, 1200);
  } else {
    await fetchHeatmapRest(token, { replace: true, preserveView: false });
  }
}

function applyHeatmapHistoryResult(message) {
  state.heatmap.historyLoading = false;
  const incoming = Array.isArray(message?.buckets) ? message.buckets : [];
  for (const bucket of incoming) {
    if (bucket && Number.isFinite(Number(bucket.timeMs))) {
      state.heatmap.bucketsByTime.set(Number(bucket.timeMs), bucket);
    }
  }
  state.heatmap.hasMore = message?.hasMore === true;
  if (message?.error) {
    state.heatmap.hasMore = false;
    state.heatmap.historyErrorShown = true;
  }
  if (incoming.length > 0 && message?.persistence) {
    state.heatmap.status = { ...(state.heatmap.status ?? {}), persistence: message.persistence };
  }
  if (message?.mbo) state.mbo.status = message.mbo;
  if (!heatmapRenderer) return;
  heatmapRenderer.setHistoryLoading(false);
  heatmapRenderer.setHasMore(state.heatmap.hasMore);
  if (incoming.length > 0) {
    heatmapRenderer.upsertBuckets(incoming, { preserveView: true });
  } else {
    if (message?.hasMore !== true && heatmapRenderer) heatmapRenderer.lastHistoryRequestedFor = null;
    heatmapRenderer.render();
  }
  updateModeStatus();
}

function requestHeatmapHistory(beforeMs) {
  if (state.mode !== 'heatmap' || state.heatmap.historyLoading || !state.heatmap.hasMore) return;
  const before = Number(beforeMs);
  if (!Number.isFinite(before) || before <= 0) return;
  state.heatmap.historyLoading = true;
  if (heatmapRenderer) heatmapRenderer.setHistoryLoading(true);
  updateModeStatus();
  // Size the older-history page to cover blank space revealed by horizontal
  // zoom-out, using coarser server columns for wide spans.
  const view = heatmapRenderer?.getViewState?.() ?? {};
  const neededMs = Number.isFinite(Number(view.viewStart)) ? Math.max(0, before - Number(view.viewStart)) : 0;
  const { limitMs, targetMs } = planHeatmapHistoryRequest({
    neededMs,
    historyMs: heatmapHistoryMs(),
    maxViewMs: HEATMAP_MAX_VIEW_MS,
  });
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendWs({ type: 'heatmap-history', beforeMs: before, limitMs, targetMs });
    return;
  }
  const token = ++state.heatmap.historyRequestId;
  fetch(
    `/api/heatmap?beforeMs=${encodeURIComponent(before)}&limitMs=${encodeURIComponent(limitMs)}&targetMs=${encodeURIComponent(targetMs)}`,
    { cache: 'no-store' },
  )
    .then(async (response) => {
      const data = await response.json().catch(() => ({}));
      if (token !== state.heatmap.historyRequestId || state.mode !== 'heatmap') return;
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      applyHeatmapHistoryResult(data);
    })
    .catch(() => {
      if (token !== state.heatmap.historyRequestId || state.mode !== 'heatmap') return;
      state.heatmap.historyLoading = false;
      state.heatmap.hasMore = false;
      if (heatmapRenderer) {
        heatmapRenderer.setHistoryLoading(false);
        heatmapRenderer.setHasMore(false);
        heatmapRenderer.lastHistoryRequestedFor = null;
      }
      updateModeStatus();
    });
}

function handleHeatmapSnapshot(message) {
  if (state.mode !== 'heatmap' || !heatmapRenderer) return;
  if (Number.isFinite(Number(message.historyMs)) && Number(message.historyMs) !== heatmapHistoryMs()) {
    return;
  }
  if (state.heatmap.loadFallbackTimer) {
    clearTimeout(state.heatmap.loadFallbackTimer);
    state.heatmap.loadFallbackTimer = 0;
  }
  state.heatmap.wsSnapshotReceived = true;
  const hadData = state.heatmap.bucketsByTime.size > 0;
  applyHeatmapResult(message, { replace: false, preserveView: hadData });
}

function handleHeatmapUpdate(message) {
  if (state.mode !== 'heatmap' || !heatmapRenderer) return;
  const incoming = Array.isArray(message?.buckets) ? message.buckets : [];
  if (incoming.length === 0) return;
  const wasEmpty = state.heatmap.bucketsByTime.size === 0;
  for (const bucket of incoming) {
    if (bucket && Number.isFinite(Number(bucket.timeMs))) {
      // Mark live columns so follow-mode compaction only coarsens live data,
      // never recorded history loaded from the server.
      state.heatmap.bucketsByTime.set(Number(bucket.timeMs), { ...bucket, _live: true });
    }
  }
  const latest = incoming[incoming.length - 1];
  if (state.heatmap.status && latest?.source) state.heatmap.status.source = latest.source;
  const compacted = compactHeatmapClientLiveBuckets();
  const pruned = pruneHeatmapClientWindow();
  if (compacted || pruned) {
    // Buckets were merged/removed in the client buffer, so replace (rather
    // than upsert) the renderer's data while preserving the follow view.
    heatmapRenderer.setData({
      buckets: sortedHeatmapBuckets(),
      instrument: state.instrument,
      settings: state.settings,
      status: heatmapRendererStatus(),
      preserveView: true,
    });
    syncHeatmapControls();
  } else {
    heatmapRenderer.upsertBuckets(incoming, { preserveView: true });
  }
  if (wasEmpty) updateOverlays();
  else updateModeStatus();
  applyBarPeriodNote();
}

function updateHeatmapLivePrice() {
  if (!heatmapRenderer) return;
  const view = currentQuoteView();
  heatmapRenderer.setLivePrice(view.lastPrice ?? state.lastTrade?.price ?? null, state.lastTrade?.eventTimeMs ?? null);
}

function restoreCandleChart() {
  const candles = state.sortedTimes.map((time) => barToCandle(state.barsByTime.get(time)));
  const volumes = state.sortedTimes.map((time) => barToVolume(state.barsByTime.get(time)));
  candleSeries.setData(candles);
  volumeSeries.setData(volumes);
  if (state.sortedTimes.length > 0) chart.timeScale().fitContent();
  updatePriceLine();
  applyValueArea();
  applyVpocSteps();
  scheduleValueAreaLabels();
  updateOverlays();
}

function setMode(nextMode) {
  const mode = ['candle', 'footprint', 'tpo', 'heatmap'].includes(nextMode) ? nextMode : 'candle';
  const previous = state.mode;
  if (previous === 'heatmap' && mode !== 'heatmap') {
    sendWs({ type: 'heatmap-unsubscribe' });
    if (state.heatmap.loadFallbackTimer) {
      clearTimeout(state.heatmap.loadFallbackTimer);
      state.heatmap.loadFallbackTimer = 0;
    }
    ++state.heatmap.requestId;
    state.heatmap.loading = false;
    state.heatmap.historyLoading = false;
  }
  state.mode = mode;
  try {
    window.localStorage.setItem(MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage errors
  }
  els.chart.classList.remove('chart-mode-candle', 'chart-mode-footprint', 'chart-mode-tpo', 'chart-mode-heatmap');
  els.chart.classList.add(`chart-mode-${mode}`);
  if (els.modeSelect) els.modeSelect.value = mode;
  els.tooltip.hidden = true;
  els.tooltip.textContent = '';
  applyBarPeriodNote();
  renderSettingsUI();
  syncHeatmapControls();
  if (mode === 'candle') {
    if (previous !== 'candle') restoreCandleChart();
    else updateOverlays();
    return;
  }
  if (mode === 'footprint') {
    loadFootprintData();
    return;
  }
  if (mode === 'tpo') {
    loadTpoData();
    return;
  }
  if (mode === 'heatmap') {
    loadHeatmapData({ preserveView: false });
    updateOverlays();
  }
}

function applyStatePayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  let instrumentChanged = false;
  if (payload.instrument) {
    const key = instrumentKeyFor(payload.instrument);
    if (key !== state.instrumentKey) {
      state.instrument = payload.instrument;
      state.instrumentKey = key;
      instrumentChanged = true;
      applyInstrument();
    }
  }
  state.lastTrade = payload.lastTrade || null;
  state.quote = payload.quote || null;
  state.providerStatus = payload.status || null;
  const previousMboState = state.mbo.status?.state;
  if (payload.mbo) state.mbo.status = payload.mbo;
  state.valueArea = payload.valueArea || null;
  state.valueAreaLevels = Array.isArray(payload.valueAreaLevels) ? payload.valueAreaLevels : [];
  state.previousValueArea = payload.previousValueArea || null;
  state.sessionProfiles = Array.isArray(payload.sessionProfiles) ? payload.sessionProfiles : [];
  state.sessionLevels = payload.sessionLevels || null;
  state.rthStudy = payload.rthStudy || null;
  const nextSessionKey = activeSessionKeyFromPayload(payload);
  if (nextSessionKey) {
    const changed = Boolean(state.activeSessionKey) && nextSessionKey !== state.activeSessionKey;
    state.activeSessionKey = nextSessionKey;
    if (changed && state.mode === 'tpo') loadTpoData();
  }
  if (Number.isFinite(Number(payload.barPeriod)) && Number(payload.barPeriod) > 0) {
    const nextPeriod = Number(payload.barPeriod);
    if (nextPeriod !== state.barPeriod) {
      state.barPeriod = nextPeriod;
      applyBarPeriodNote();
    }
  }
  if (Number.isFinite(Number(payload.serverTime))) state.serverTime = Number(payload.serverTime);
  if (Number.isFinite(Number(payload.seq))) state.lastSnapshotSeq = Number(payload.seq);
  updateSessionBadge();
  updateLastBar();
  updatePriceLine();
  applyValueArea();
  updateProbabilityLive();
  updateTpoLivePrice();
  updateHeatmapLivePrice();
  if (state.mode === 'heatmap' && heatmapRenderer) {
    if (previousMboState !== state.mbo.status?.state) {
      heatmapRenderer.setStatus(heatmapRendererStatus());
    }
    if (instrumentChanged) {
      loadHeatmapData({ preserveView: false });
    }
  }
  renderQuoteAndStatus();
}

function handleSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  const nextInstrument = snapshot.instrument || null;
  const nextKey = instrumentKeyFor(nextInstrument);
  const instrumentChanged = nextKey !== state.instrumentKey;
  state.instrument = nextInstrument;
  state.instrumentKey = nextKey;
  state.lastTrade = snapshot.lastTrade || null;
  state.quote = snapshot.quote || null;
  state.providerStatus = snapshot.status || null;
  if (snapshot.mbo) state.mbo.status = snapshot.mbo;
  state.valueArea = snapshot.valueArea || null;
  state.valueAreaLevels = Array.isArray(snapshot.valueAreaLevels) ? snapshot.valueAreaLevels : [];
  state.previousValueArea = snapshot.previousValueArea || null;
  state.sessionProfiles = Array.isArray(snapshot.sessionProfiles) ? snapshot.sessionProfiles : [];
  state.sessionLevels = snapshot.sessionLevels || null;
  state.rthStudy = snapshot.rthStudy || null;
  const nextSessionKey = activeSessionKeyFromPayload(snapshot);
  if (nextSessionKey) state.activeSessionKey = nextSessionKey;
  if (Number.isFinite(Number(snapshot.barPeriod))) state.barPeriod = Number(snapshot.barPeriod);
  if (Number.isFinite(Number(snapshot.serverTime))) state.serverTime = Number(snapshot.serverTime);
  if (Number.isFinite(Number(snapshot.seq))) state.lastSnapshotSeq = Number(snapshot.seq);
  if (instrumentChanged) {
    state.footprint.mboBuckets = new Map();
    state.footprint.mboIndex = null;
    if (footprintRenderer) footprintRenderer.setMboActivity(null);
    state.mbo.snapshot = null;
  }
  if (state.instrument && instrumentChanged) applyInstrument();
  applyBarPeriodNote();
  resetBars(snapshot.bars || []);
  updatePriceLine();
  applyValueArea();
  updateProbabilityLive();
  updateTpoLivePrice();
  renderQuoteAndStatus();
  if (state.mode === 'footprint') loadFootprintData();
  else if (state.mode === 'tpo') loadTpoData();
  else if (state.mode === 'heatmap' && instrumentChanged) loadHeatmapData({ preserveView: false });
}

function handleMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;
  if (Number.isFinite(Number(message.seq))) state.lastSnapshotSeq = Number(message.seq);
  if (message.type === 'snapshot') {
    handleSnapshot(message.snapshot);
    return;
  }
  if (message.type === 'bars') {
    upsertBars(message.bars);
    return;
  }
  if (message.type === 'state') {
    applyStatePayload(message.state);
    return;
  }
  if (message.type === 'footprint-bars') {
    if (state.mode !== 'footprint' || !footprintRenderer) return;
    if (!footprintMessageMatches(message)) return;
    const incoming = Array.isArray(message.bars) ? message.bars : [];
    const removedSeqs = Array.isArray(message.removedSeqs)
      ? message.removedSeqs.map((seq) => Number(seq)).filter((seq) => Number.isFinite(seq))
      : [];
    if (incoming.length === 0 && removedSeqs.length === 0) return;
    const map = new Map(state.footprint.bars.map((bar) => [bar.seq, bar]));
    for (const bar of incoming) map.set(bar.seq, bar);
    for (const seq of removedSeqs) map.delete(seq);
    state.footprint.bars = [...map.values()].sort((a, b) => a.seq - b.seq);
    if (incoming.length > 0) footprintRenderer.upsertBars(incoming);
    if (removedSeqs.length > 0) footprintRenderer.removeBars(removedSeqs);
    updateOverlays();
    return;
  }
  if (message.type === 'footprint-reset') {
    if (state.mode === 'footprint') loadFootprintData();
    return;
  }
  if (message.type === 'mbo-activity') {
    const buckets = Array.isArray(message.buckets) ? message.buckets : [];
    if (buckets.length === 0) return;
    mergeMboActivityBuckets(state.footprint.mboBuckets, buckets);
    if (state.mode === 'footprint') scheduleFootprintMboRepaint();
    return;
  }
  if (message.type === 'minutes') {
    if (state.mode !== 'tpo') return;
    for (const minute of Array.isArray(message.minutes) ? message.minutes : []) {
      if (minute && Number.isFinite(Number(minute.time))) {
        state.tpo.minutesByTime.set(Math.floor(Number(minute.time)), minute);
      }
    }
    scheduleTpoRecompute();
    return;
  }
  if (message.type === 'minutes-reset') {
    if (state.mode === 'tpo') loadTpoData();
    return;
  }
  if (message.type === 'heatmap-snapshot') {
    handleHeatmapSnapshot(message);
    return;
  }
  if (message.type === 'heatmap-update') {
    handleHeatmapUpdate(message);
    return;
  }
  if (message.type === 'heatmap-history') {
    if (state.mode === 'heatmap') applyHeatmapHistoryResult(message);
    return;
  }
  if (message.type === 'heatmap-reset') {
    if (state.mode !== 'heatmap' || !heatmapRenderer) return;
    ++state.heatmap.historyRequestId;
    state.heatmap.bucketsByTime.clear();
    state.heatmap.status = null;
    state.heatmap.loading = true;
    state.heatmap.error = null;
    state.heatmap.hasMore = false;
    state.heatmap.historyLoading = false;
    heatmapRenderer.setHasMore(false);
    heatmapRenderer.setHistoryLoading(false);
    heatmapRenderer.setData({
      buckets: [],
      instrument: state.instrument,
      settings: state.settings,
      status: heatmapRendererStatus({ loading: true }),
      preserveView: false,
    });
    updateOverlays();
    return;
  }
  if (message.type === 'mbo-snapshot' || message.type === 'mbo') {
    if (!message.mbo) return;
    state.mbo.snapshot = message.mbo;
    state.mbo.status = message.mbo;
    renderMboLadder();
  }
}

function formatMboStatus(mbo) {
  if (!mbo) return 'Waiting for MBO data…';
  const parts = [String(mbo.state || 'unknown').toUpperCase()];
  if (mbo.symbol) parts.push(`${mbo.symbol}${mbo.exchange ? `/${mbo.exchange}` : ''}`);
  if (Number.isFinite(Number(mbo.ordersCount))) parts.push(`${formatVolume(mbo.ordersCount)} orders`);
  if (mbo.sequence !== undefined) parts.push(`seq ${mbo.sequence}`);
  if (mbo.detail) parts.push(String(mbo.detail));
  return parts.join(' · ');
}

const MBO_SUBSCRIBE_OPTIONS = Object.freeze({ levels: 10, depthTicks: 60, orders: 8 });
const MBO_MAX_COMPACT_CHIPS = 4;
const MBO_MAX_VISIBLE_MARKERS = 3;

function renderMboLadder() {
  if (!els.mboPanel || !els.mboLadder || !els.mboStatus) return;
  const mbo = state.mbo.snapshot ?? state.mbo.status;
  const statusState = mbo?.state ?? 'connecting';
  els.mboStatus.className = `mbo-status mbo-${statusState}`;
  els.mboStatus.textContent = formatMboStatus(mbo);
  if (els.mboToggle) {
    els.mboToggle.classList.toggle('mbo-active', state.mbo.open);
    els.mboToggle.setAttribute('aria-expanded', state.mbo.open ? 'true' : 'false');
  }
  const ladder = els.mboLadder;
  const previousScrollTop = ladder.scrollTop;
  ladder.replaceChildren();
  if (!state.mbo.open) return;
  const hasBids = Array.isArray(mbo?.bids) && mbo.bids.length > 0;
  const hasAsks = Array.isArray(mbo?.asks) && mbo.asks.length > 0;
  if (!mbo || (!hasBids && !hasAsks)) {
    const empty = document.createElement('div');
    empty.className = 'mbo-empty';
    empty.textContent =
      statusState === 'disabled'
        ? 'MBO/DBO is disabled in server config (MBO_ENABLED).'
        : statusState === 'unavailable'
          ? `MBO unavailable${mbo?.detail ? `: ${mbo.detail}` : ''}`
          : statusState === 'syncing'
            ? 'Syncing order-by-order snapshot…'
            : 'Waiting for order-by-order book…';
    ladder.scrollTop = 0;
    ladder.append(empty);
    return;
  }
  const bids = hasBids ? mbo.bids : [];
  const asks = hasAsks ? mbo.asks : [];
  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  const precision = precisionFor();
  const nowMs = Date.now();
  let maxLevelSize = 1;
  for (const level of [...bids, ...asks]) {
    if (Number(level?.size) > maxLevelSize) maxLevelSize = Number(level.size);
  }

  const appendRow = (side, level) => {
    const activitySide = side === 'bid' ? 'buy' : 'sell';
    const summary = describeMboLevelActivity(level, activitySide, { nowMs });
    const row = document.createElement('div');
    let rowClass = `mbo-row mbo-${side}`;
    if (summary.recent && summary.eventType) rowClass += ` mbo-flash-${summary.eventType}`;
    if (summary.absorption) rowClass += ' mbo-has-absorption';
    if (summary.wall) rowClass += ' mbo-has-wall';
    row.className = rowClass;
    const depthPct = Math.max(0, Math.min(100, ((Number(level.size) || 0) / maxLevelSize) * 100));
    row.style.setProperty('--mbo-depth', `${depthPct.toFixed(1)}%`);
    row.style.setProperty(
      '--mbo-depth-color',
      side === 'bid' ? 'rgba(126, 231, 135, 0.10)' : 'rgba(255, 107, 138, 0.10)',
    );

    const priceEl = document.createElement('span');
    priceEl.className = 'mbo-price';
    priceEl.textContent = formatPriceValue(level.price, precision);

    const totalEl = document.createElement('span');
    totalEl.className = 'mbo-total';
    totalEl.textContent = formatVolume(level.size);
    totalEl.title = `Total resting size ${formatVolume(level.size)}`;
    const countEl = document.createElement('span');
    countEl.className = 'mbo-count';
    countEl.textContent = `${formatVolume(level.orderCount)} ord`;
    countEl.title = `${level.orderCount} resting orders`;

    const orders = Array.isArray(level.orders) ? level.orders : [];
    const largestOrders = Array.isArray(level.largestOrders) ? level.largestOrders : [];
    const totalOrderCount = Number.isFinite(Number(level.orderCount))
      ? Number(level.orderCount)
      : orders.length;

    const tagDefs = [...summary.tags];
    if (summary.wall) {
      tagDefs.push({
        code: 'WALL',
        kind: 'wall',
        value: summary.largestSize,
        title: `Largest order ${summary.wall.orderId} · size ${formatVolume(summary.largestSize)} · priority ${summary.wall.priority}`,
      });
    }
    const markersEl = document.createElement('span');
    markersEl.className = 'mbo-markers';
    for (const tag of tagDefs.slice(0, MBO_MAX_VISIBLE_MARKERS)) {
      const tagEl = document.createElement('span');
      tagEl.className = `mbo-tag mbo-tag-${tag.kind}`;
      tagEl.textContent = tag.value !== undefined ? `${tag.code} ${formatVolume(tag.value)}` : tag.code;
      tagEl.title = tag.title;
      markersEl.append(tagEl);
    }
    if (tagDefs.length > MBO_MAX_VISIBLE_MARKERS) {
      const moreTags = document.createElement('span');
      moreTags.className = 'mbo-tag mbo-tag-more';
      moreTags.textContent = `+${tagDefs.length - MBO_MAX_VISIBLE_MARKERS}`;
      moreTags.title = tagDefs
        .slice(MBO_MAX_VISIBLE_MARKERS)
        .map((tag) => tag.title || tag.code)
        .join('\n');
      markersEl.append(moreTags);
    }

    const ordersEl = document.createElement('span');
    ordersEl.className = 'mbo-orders mbo-queue';
    const showAllOrders =
      !level.ordersTruncated &&
      totalOrderCount > 0 &&
      totalOrderCount <= 6 &&
      orders.length >= totalOrderCount;
    const hasLargestList = largestOrders.length > 0;
    const displayOrders = showAllOrders
      ? orders
      : (hasLargestList ? largestOrders : orders).slice(0, MBO_MAX_COMPACT_CHIPS);
    if (!showAllOrders && displayOrders.length > 0) {
      const label = document.createElement('span');
      label.className = 'mbo-queue-label';
      label.textContent = hasLargestList ? 'LARGEST' : 'FIFO';
      label.title = hasLargestList
        ? `Showing the ${displayOrders.length} largest resting orders of ${totalOrderCount} at this level`
        : `Showing the first ${displayOrders.length} FIFO orders of ${totalOrderCount} at this level`;
      ordersEl.append(label);
    }
    for (const order of displayOrders) {
      const chip = document.createElement('span');
      const isLargest = summary.largestOrder && order.orderId === summary.largestOrder.orderId;
      const isWall = summary.wall && order.orderId === summary.wall.orderId;
      chip.className = `mbo-order mbo-order-${side}${isLargest ? ' mbo-order-largest' : ''}${isWall ? ' mbo-order-wall' : ''}`;
      chip.textContent = formatVolume(order.size);
      chip.title = `Order ${order.orderId} · size ${formatVolume(order.size)} · priority ${order.priority}${isWall ? ' · wall' : ''}`;
      chip.style.flexGrow = String(Math.max(1, Number(order.size) || 1));
      ordersEl.append(chip);
    }
    const remainingOrders = Math.max(0, totalOrderCount - displayOrders.length);
    if (remainingOrders > 0) {
      const more = document.createElement('span');
      more.className = 'mbo-order-more';
      more.textContent = `+${formatVolume(remainingOrders)}`;
      more.title = `${remainingOrders} more resting orders at this level`;
      ordersEl.append(more);
    }

    const titleParts = [];
    if (summary.title) titleParts.push(summary.title);
    if (totalOrderCount > 0) {
      const topSizes = (largestOrders.length > 0 ? largestOrders : orders)
        .slice(0, 4)
        .map((order) => formatVolume(order.size))
        .join(', ');
      titleParts.push(
        `${totalOrderCount} resting orders · total ${formatVolume(level.size)}${topSizes ? ` · largest: ${topSizes}` : ''}`,
      );
    }
    if (titleParts.length > 0) row.title = titleParts.join('\n');

    row.append(priceEl, totalEl, countEl, markersEl, ordersEl);
    ladder.append(row);
  };

  for (let i = asks.length - 1; i >= 0; i -= 1) appendRow('ask', asks[i]);
  const spread = document.createElement('div');
  spread.className = 'mbo-row mbo-spread';
  spread.textContent = `Best bid ${bestBid !== null ? formatPriceValue(bestBid, precision) : '—'}  /  Best ask ${bestAsk !== null ? formatPriceValue(bestAsk, precision) : '—'}`;
  ladder.append(spread);
  for (const level of bids) appendRow('bid', level);
  ladder.scrollTop = previousScrollTop;
}

function stopMboRenderTimer() {
  if (state.mbo.renderTimer) {
    clearInterval(state.mbo.renderTimer);
    state.mbo.renderTimer = 0;
  }
}

function startMboRenderTimer() {
  if (state.mbo.renderTimer) return;
  // Expire event flashes and activity tags even when no new MBO delta arrives.
  state.mbo.renderTimer = window.setInterval(() => {
    if (state.mbo.open) renderMboLadder();
  }, 1000);
}

function setMboPanelOpen(open) {
  state.mbo.open = Boolean(open);
  if (els.mboPanel) els.mboPanel.hidden = !state.mbo.open;
  if (els.mboToggle) {
    els.mboToggle.setAttribute('aria-expanded', state.mbo.open ? 'true' : 'false');
    els.mboToggle.classList.toggle('mbo-active', state.mbo.open);
  }
  if (state.mbo.open) {
    if (els.settingsPanel && !els.settingsPanel.hidden) openSettingsPanel(false);
    if (state.probabilities.open) setProbabilityPanelOpen(false);
    startMboRenderTimer();
    sendWs({ type: 'mbo-subscribe', ...MBO_SUBSCRIBE_OPTIONS });
    renderMboLadder();
    if (els.mboStatus && !state.mbo.snapshot && !state.mbo.status) {
      els.mboStatus.textContent = 'Subscribing to MBO…';
    }
  } else {
    stopMboRenderTimer();
    sendWs({ type: 'mbo-unsubscribe' });
    renderMboLadder();
  }
}

// ---------- Conditional probabilities panel ----------

function buildProbabilityTableElement(table) {
  const wrap = document.createElement('div');
  wrap.className = 'prob-table-wrap';
  const tableEl = document.createElement('table');
  tableEl.className = `prob-table prob-table-${table.kind || 'generic'}`;
  const regimeKeys = Array.isArray(table.headerRegimeKeys) ? table.headerRegimeKeys : [];
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const [index, header] of (Array.isArray(table.headers) ? table.headers : []).entries()) {
    const th = document.createElement('th');
    th.textContent = String(header ?? '');
    const regime = regimeKeys[index];
    if (regime) th.dataset.regime = String(regime);
    headRow.append(th);
  }
  thead.append(headRow);
  tableEl.append(thead);

  const tbody = document.createElement('tbody');
  for (const row of Array.isArray(table.rows) ? table.rows : []) {
    if (!row) continue;
    const tr = document.createElement('tr');
    const targetKeys = Array.isArray(row.targetKeys) ? row.targetKeys : [];
    if (targetKeys.length > 0 && row.hitMode) {
      tr.dataset.targetKeys = targetKeys.join(',');
      tr.dataset.hitMode = row.hitMode;
    }
    for (const [index, cell] of (Array.isArray(row.cells) ? row.cells : []).entries()) {
      const td = document.createElement('td');
      td.textContent = String(cell ?? '');
      if (index === table.targetCellIndex) td.classList.add('prob-target');
      const regime = regimeKeys[index];
      if (regime) td.dataset.regime = String(regime);
      tr.append(td);
    }
    tbody.append(tr);
  }
  tableEl.append(tbody);
  wrap.append(tableEl);
  return wrap;
}

function renderProbabilityPanel() {
  if (!els.probBody || !els.probStatus) return;
  const probabilities = state.probabilities;
  els.probBody.replaceChildren();
  if (!probabilities.available || !probabilities.report) {
    const empty = document.createElement('div');
    empty.className = 'prob-empty';
    empty.textContent = probabilities.loading
      ? 'Loading conditional probabilities…'
      : probabilities.error
        ? `Conditional probabilities unavailable: ${probabilities.error}`
        : 'Conditional probabilities file not found.';
    els.probBody.append(empty);
    updateProbabilityLive();
    return;
  }
  const blocks = Array.isArray(probabilities.report.blocks) ? probabilities.report.blocks : [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'heading') {
      const level = Math.max(1, Math.min(4, Number(block.level) || 2));
      const heading = document.createElement(`h${level}`);
      heading.className = `prob-heading prob-heading-${level}`;
      heading.textContent = String(block.text ?? '');
      els.probBody.append(heading);
    } else if (block.type === 'paragraph') {
      const paragraph = document.createElement('p');
      paragraph.className = 'prob-paragraph';
      paragraph.textContent = String(block.text ?? '');
      els.probBody.append(paragraph);
    } else if (block.type === 'table' && block.table) {
      els.probBody.append(buildProbabilityTableElement(block.table));
    }
  }
  if (els.probBody.childElementCount === 0) {
    const empty = document.createElement('div');
    empty.className = 'prob-empty';
    empty.textContent = 'The conditional probabilities file contains no report blocks.';
    els.probBody.append(empty);
  }
  updateProbabilityLive();
}

function updateProbabilityLive() {
  if (els.probStatus) els.probStatus.textContent = describeProbabilityStudy(state.rthStudy);
  if (!els.probBody) return;
  const touched = state.rthStudy?.touched ?? null;
  for (const row of els.probBody.querySelectorAll('tr[data-target-keys]')) {
    const keys = String(row.dataset.targetKeys || '')
      .split(',')
      .filter(Boolean);
    const hit = evaluateReportRowHit(keys, row.dataset.hitMode || null, touched);
    row.classList.toggle('prob-row-hit', hit);
    const target = row.querySelector('.prob-target');
    if (target) target.title = hit ? 'Hit during RTH' : '';
  }
  const regime = state.rthStudy?.phase === 'pre' ? null : state.rthStudy?.regime ?? null;
  for (const cell of els.probBody.querySelectorAll('[data-regime]')) {
    cell.classList.toggle('prob-current-column', Boolean(regime) && cell.dataset.regime === regime);
  }
}

async function loadConditionalProbabilities() {
  const token = ++state.probabilities.requestId;
  state.probabilities.loading = true;
  try {
    const response = await fetch('/api/conditional-probabilities', { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (token !== state.probabilities.requestId) return;
    state.probabilities.loading = false;
    state.probabilities.loaded = true;
    const available = Boolean(response.ok && data.available && data.report);
    state.probabilities.available = available;
    state.probabilities.error = response.ok ? data.error || null : data.error || `HTTP ${response.status}`;
    if (data.rthStudy) state.rthStudy = data.rthStudy;
    if (available) {
      state.probabilities.report = data.report;
    } else {
      state.probabilities.report = null;
      if (state.probabilities.open) setProbabilityPanelOpen(false);
    }
    if (els.probToggle) els.probToggle.hidden = !available;
    updateProbabilityLive();
    if (state.mode === 'candle') scheduleValueAreaLabels();
    if (state.probabilities.open) renderProbabilityPanel();
  } catch (error) {
    if (token !== state.probabilities.requestId) return;
    state.probabilities.loading = false;
    state.probabilities.loaded = true;
    state.probabilities.error = error instanceof Error ? error.message : String(error);
    if (!state.probabilities.available) {
      state.probabilities.report = null;
      if (els.probToggle) els.probToggle.hidden = true;
      if (state.probabilities.open) setProbabilityPanelOpen(false);
    }
    updateProbabilityLive();
  }
}

function setProbabilityPanelOpen(open) {
  const next = Boolean(open) && state.probabilities.available;
  state.probabilities.open = next;
  if (els.probPanel) els.probPanel.hidden = !next;
  if (els.probToggle) {
    els.probToggle.setAttribute('aria-expanded', next ? 'true' : 'false');
    els.probToggle.classList.toggle('prob-active', next);
  }
  if (next) {
    if (els.settingsPanel && !els.settingsPanel.hidden) openSettingsPanel(false);
    if (state.mbo.open) setMboPanelOpen(false);
    renderProbabilityPanel();
  }
}

function getSetting(path) {
  const [group, key] = path.split('.');
  return state.settings[group]?.[key];
}

function withSetting(path, value) {
  const [group, key] = path.split('.');
  const next = {
    footprint: { ...state.settings.footprint },
    tpo: { ...state.settings.tpo },
    heatmap: { ...state.settings.heatmap },
  };
  next[group][key] = value;
  return normalizeSettings(next);
}

function tpoLetterPriceLabel(ticks) {
  const tickSize =
    Number.isFinite(Number(state.instrument?.tickSize)) && Number(state.instrument.tickSize) > 0
      ? Number(state.instrument.tickSize)
      : 0.25;
  const precision = precisionFor();
  return `${ticks} tick${ticks === 1 ? '' : 's'} (${formatPriceValue(ticks * tickSize, precision)})`;
}

function buildSettingRow(field) {
  const value = getSetting(field.key);
  const label = `<label for="set-${field.key.replace('.', '-')}">${field.label}</label>`;
  let control = '';
  const id = `set-${field.key.replace('.', '-')}`;
  if (field.type === 'checkbox') {
    control = `<input id="${id}" type="checkbox" data-setting="${field.key}" ${value ? 'checked' : ''} />`;
  } else if (field.type === 'select') {
    const options = field.options
      .map((option) => {
        const optionValue = typeof option === 'object' ? option.value : option;
        const optionLabel = typeof option === 'object' ? option.label : String(option);
        return `<option value="${optionValue}" ${String(value) === String(optionValue) ? 'selected' : ''}>${optionLabel}</option>`;
      })
      .join('');
    control = `<select id="${id}" data-setting="${field.key}">${options}</select>`;
  } else {
    const attrs = [
      `id="${id}"`,
      'type="number"',
      `data-setting="${field.key}"`,
      `value="${value}"`,
      field.min !== undefined ? `min="${field.min}"` : '',
      field.max !== undefined ? `max="${field.max}"` : '',
      field.step !== undefined ? `step="${field.step}"` : '',
    ]
      .filter(Boolean)
      .join(' ');
    control = `<input ${attrs} />`;
  }
  return `<div class="setting-row">${label}${control}</div>`;
}

function settingsSchemaForMode(mode) {
  if (mode === 'footprint') {
    return [
      {
        title: 'Bar formation (price rotation)',
        fields: [
          { key: 'footprint.rotationMode', label: 'Rotation mode', type: 'select', options: [
            { value: 'confirmed', label: 'Confirmed swing (anti-chop)' },
            { value: 'fast', label: 'Fast rotation (legacy)' },
          ] },
          { key: 'footprint.rotationTicks', label: 'Rotation ticks (N)', type: 'number', min: 1, max: 200, step: 1 },
          { key: 'footprint.minLegTicks', label: 'Minimum leg ticks (arm)', type: 'number', min: 1, max: 400, step: 1 },
          { key: 'footprint.retracePct', label: 'Retracement confirmation (% of leg)', type: 'number', min: 0, max: 100, step: 1 },
          { key: 'footprint.historySessions', label: 'History sessions to load', type: 'select', options: [
            { value: 1, label: 'Current session (fast)' },
            { value: 2, label: 'Last 2 sessions' },
            { value: 3, label: 'Last 3 sessions' },
            { value: 6, label: 'Last 6 sessions' },
          ] },
          { key: 'footprint.source', label: 'Trade classification', type: 'select', options: [
            { value: 'rotation', label: 'Rotation (tick rule)' },
            { value: 'rithmic', label: 'Rithmic bid/ask' },
          ] },
          { key: 'footprint.ticksPerRow', label: 'Display ticks per row', type: 'select', options: [
            { value: 1, label: '1 tick' },
            { value: 2, label: '2 ticks' },
            { value: 4, label: '4 ticks' },
            { value: 8, label: '8 ticks' },
          ] },
        ],
        note: 'Confirmed swing (default): a leg must first extend at least the minimum leg ticks from its origin pivot, then a retracement of at least max(Rotation ticks, Retracement % of leg range) confirms the pivot. The bar splits at the actual pivot extreme, so the retrace prints belong to the new bar; a failed pivot that is taken out before the new leg arms merges back into the prior bar. Fast rotation is the legacy rule: any N-tick move against the running extreme starts a new bar at the trigger print. Minimum leg ticks is clamped to at least Rotation ticks. Every price row always displays raw bid x ask volume.',
      },
      {
        title: 'Bid x Ask profile background',
        fields: [
          { key: 'footprint.showProfile', label: 'Show bid/ask profile', type: 'checkbox' },
          { key: 'footprint.profileColor', label: 'Profile coloring', type: 'select', options: [
            { value: 'bidAsk', label: 'Bid / Ask' },
            { value: 'strongSide', label: 'Strong side' },
            { value: 'imbalance', label: 'Strong side (imbalance)' },
            { value: 'volume', label: 'Volume shaded' },
          ] },
          { key: 'footprint.scaling', label: 'Scale/shade to max of', type: 'select', options: [
            { value: 'bar', label: 'Bar' },
            { value: 'visible', label: 'Visible' },
            { value: 'chart', label: 'Chart' },
          ] },
          { key: 'footprint.contrast', label: 'Profile contrast', type: 'select', options: [
            { value: 'linear', label: 'Linear' },
            { value: 'low', label: 'Low contrast' },
            { value: 'lower', label: 'Lower contrast' },
            { value: 'lowest', label: 'Lowest contrast' },
          ] },
        ],
      },
      {
        title: 'MBO absorption / exhaustion overlay',
        fields: [
          { key: 'footprint.showMboOverlay', label: 'Show MBO row signals (A/X)', type: 'checkbox' },
          { key: 'footprint.mboMinVolume', label: 'Minimum aggressive volume for signals', type: 'number', min: 1, max: 100000, step: 1 },
        ],
        note: 'Heuristic overlays from live Depth-by-Order activity: A = passive-side absorption, X = aggressive-side exhaustion into a rejected bar extreme. Cancels/pulls are not marked on Footprint because they are too frequent; pull metrics remain in server analytics and the MBO ladder. Resting stop orders are not published in MBO.',
      },
      {
        title: 'Stop sweep estimates (heuristic)',
        fields: [
          { key: 'footprint.showStopRuns', label: 'Show stop sweep estimates', type: 'checkbox' },
          { key: 'footprint.stopRejectedOnly', label: 'Only show rejected sweeps', type: 'checkbox' },
          { key: 'footprint.stopMinContracts', label: 'Minimum contracts to show', type: 'number', min: 1, max: 100000, step: 1 },
          { key: 'footprint.stopLookbackBars', label: 'Stop lookback bars (N)', type: 'number', min: 1, max: 50, step: 1 },
          { key: 'footprint.stopProximityTicks', label: 'Proximity to pivot extreme (ticks)', type: 'number', min: 1, max: 200, step: 1 },
        ],
        note: 'Pivot stop estimates: only the pivot bar (the last bar before an opposite rotation) is marked, and only at its extreme price. Short stops above a pivot high count askVolume within the configured tick band below that high and above the prior N-bar high; long stops below a pivot low count bidVolume within the band above that low and below the prior N-bar low. Nothing is shown until the next bar rotates against the pivot, and volume earlier in the move is excluded. Rejected estimates additionally close back inside the prior range or show MBO exhaustion. Resting stop orders are not published in MBO — treat values as estimates.',
      },
      {
        title: 'Bid x Ask text & imbalance',
        fields: [
          { key: 'footprint.textColor', label: 'Text coloring', type: 'select', options: [
            { value: 'bidAsk', label: 'Bid / Ask' },
            { value: 'strongSide', label: 'Strong side (same price)' },
            { value: 'imbalance', label: 'Strong side (imbalance)' },
            { value: 'mono', label: 'Constant' },
          ] },
          { key: 'footprint.imbalancePercent', label: 'Imbalance % of weak side', type: 'number', min: 100, max: 1000, step: 5 },
          { key: 'footprint.weakSideMin', label: 'Weak-side minimum volume', type: 'number', min: 0, max: 100000, step: 1 },
          { key: 'footprint.maxFontSize', label: 'Max font size', type: 'number', min: 8, max: 20, step: 1 },
          { key: 'footprint.rightMarginBars', label: 'Right margin (bar widths)', type: 'number', min: 0, max: 8, step: 1 },
          { key: 'footprint.highlightPoc', label: 'Highlight volume POC', type: 'checkbox' },
          { key: 'footprint.showCandle', label: 'Show narrow candle', type: 'checkbox' },
          { key: 'footprint.showBarTitle', label: 'Show bar Volume/Delta/Time title', type: 'checkbox' },
        ],
      },
    ];
  }
  if (mode === 'tpo') {
    return [
      {
        title: 'Profiles & letters',
        fields: [
          { key: 'tpo.sessions', label: 'Sessions', type: 'select', options: [
            { value: 'all', label: 'Evening + RTH (split)' },
            { value: 'rth', label: 'RTH only' },
            { value: 'evening', label: 'Evening only' },
          ] },
          { key: 'tpo.maxSessions', label: 'Max sessions shown', type: 'number', min: 1, max: 30, step: 1 },
          { key: 'tpo.bracketMinutes', label: 'Minutes per letter', type: 'number', min: 1, max: 240, step: 1 },
          { key: 'tpo.letterTicks', label: 'Letter price range', type: 'select', options: [
            { value: 1, label: tpoLetterPriceLabel(1) },
            { value: 2, label: tpoLetterPriceLabel(2) },
            { value: 4, label: tpoLetterPriceLabel(4) },
          ] },
          { key: 'tpo.display', label: 'Display', type: 'select', options: [
            { value: 'letters', label: 'Letters (blocks when too small)' },
            { value: 'blocks', label: 'Blocks' },
          ] },
          { key: 'tpo.splitColumns', label: 'Split brackets into columns', type: 'checkbox' },
          { key: 'tpo.colorMode', label: 'Coloring', type: 'select', options: [
            { value: 'bracket', label: 'Bracket palette' },
            { value: 'mono', label: 'Monochrome' },
            { value: 'count', label: 'TPO count shading' },
            { value: 'volume', label: 'Volume shading' },
          ] },
        ],
      },
      {
        title: 'Value area & levels',
        fields: [
          { key: 'tpo.valueAreaMethod', label: 'Value area method', type: 'select', options: [
            { value: 'A', label: 'Method A (two rows)' },
            { value: 'B', label: 'Method B' },
          ] },
          { key: 'tpo.valueAreaPercent', label: 'Value area %', type: 'number', min: 50, max: 95, step: 1 },
          { key: 'tpo.showPOC', label: 'Show TPO POC', type: 'checkbox' },
          { key: 'tpo.showVA', label: 'Show TPO VAH/VAL', type: 'checkbox' },
          { key: 'tpo.showSingles', label: 'Highlight singles', type: 'checkbox' },
          { key: 'tpo.showVolumeBars', label: 'Show volume bars', type: 'checkbox' },
          { key: 'tpo.showVolumeVA', label: 'Show volume POC/VA lines', type: 'checkbox' },
          { key: 'tpo.showIB', label: 'Show Initial Balance', type: 'checkbox' },
          { key: 'tpo.ibMinutes', label: 'Initial Balance minutes', type: 'number', min: 1, max: 240, step: 1 },
          { key: 'tpo.showOR', label: 'Show Opening Range', type: 'checkbox' },
          { key: 'tpo.orMinutes', label: 'Opening Range minutes', type: 'number', min: 1, max: 120, step: 1 },
        ],
      },
    ];
  }
  if (mode === 'heatmap') {
    return [
      {
        title: 'Liquidity heatmap',
        fields: [
          { key: 'heatmap.depthTicks', label: 'Liquidity depth each side (ticks, 10–80)', type: 'number', min: 10, max: 80, step: 1 },
          { key: 'heatmap.brightness', label: 'Liquidity brightness (%)', type: 'number', min: 25, max: 200, step: 5 },
          { key: 'heatmap.scaleMode', label: 'Color scale', type: 'select', options: [
            { value: 'auto', label: 'Auto (all loaded data min → 98th percentile)' },
            { value: 'fixed', label: 'Fixed full-red upper bound' },
          ] },
          { key: 'heatmap.scaleContracts', label: 'Fixed full-red contracts (floor = detected min)', type: 'number', min: 1, max: 10000000, step: 1 },
          { key: 'heatmap.historyMinutes', label: 'Initial history loaded (minutes)', type: 'number', min: 1, max: 30, step: 1 },
        ],
        note: 'Colors run dark blue → blue → light blue → yellow → red across the range of detected resting liquidity in ALL currently loaded data and prices — not just the visible price rows — so panning or zooming the price view never shifts colors. The darkest blue is the minimum positive liquidity detected (not zero); zero/absent liquidity stays undrawn background, and hatched intervals mean no recorded book. Auto uses the loaded-data minimum as the floor and the 98th percentile as full red; fixed mode keeps the detected floor and uses the configured upper bound. The vertical window stays sticky and auto-scrolls only when price leaves the visible range. MBO is used when synced; otherwise the aggregated L2 book is shown as a labelled fallback. Rithmic does not backfill order-book history, so history comes from this app’s local recordings.',
      },
      {
        title: 'Trade delta bubbles',
        fields: [
          { key: 'heatmap.showBubbles', label: 'Show net-delta bubbles', type: 'checkbox' },
          { key: 'heatmap.bubbleWindowMs', label: 'Aggregation window', type: 'select', options: [
            { value: 250, label: '250 ms' },
            { value: 500, label: '500 ms' },
            { value: 1000, label: '1 second' },
            { value: 2000, label: '2 seconds' },
            { value: 5000, label: '5 seconds' },
          ] },
          { key: 'heatmap.bubbleMinContracts', label: 'Minimum |net delta| (N contracts)', type: 'number', min: 1, max: 1000000, step: 1 },
        ],
        note: 'Net delta = aggressive buys − aggressive sells at each price in the window. Green bubbles mark net buying ≥ +N, red bubbles mark net selling ≤ −N; radius grows with |net delta|. Rithmic aggressor tags are used when present, otherwise the tick rule.',
      },
      {
        title: 'Stop-sweep estimates (inferred)',
        fields: [
          { key: 'heatmap.showStops', label: 'Show stop-like sweeps', type: 'checkbox' },
          { key: 'heatmap.stopMinContracts', label: 'Minimum cluster contracts', type: 'number', min: 1, max: 1000000, step: 1 },
          { key: 'heatmap.stopMaxContracts', label: 'Maximum cluster contracts (0 = no max)', type: 'number', min: 0, max: 100000000, step: 1 },
          { key: 'heatmap.stopRejectedOnly', label: 'Only show rejected sweeps', type: 'checkbox' },
          { key: 'heatmap.stopBurstMs', label: 'Burst window (ms)', type: 'number', min: 250, max: 10000, step: 50 },
          { key: 'heatmap.stopLookbackSec', label: 'Prior extreme lookback (seconds)', type: 'number', min: 1, max: 3600, step: 1 },
          { key: 'heatmap.stopMinTicks', label: 'Minimum ticks beyond prior extreme', type: 'number', min: 1, max: 200, step: 1 },
        ],
        note: 'Heuristic: one-sided aggressive bursts that take out a recent micro-extreme across multiple ticks while consuming displayed MBO liquidity with low replenishment. STOP↑ marks suspected short stops above highs; STOP↓ marks suspected long stops below lows. Resting stop orders are not published by Rithmic — these are inferred sweep candidates, not literal stop-order data.',
      },
      {
        title: 'Iceberg detection (inferred)',
        fields: [
          { key: 'heatmap.showIcebergs', label: 'Show iceberg-like replenishment', type: 'checkbox' },
          { key: 'heatmap.icebergMinCycles', label: 'Minimum consumption/refill cycles', type: 'number', min: 1, max: 100, step: 1 },
          { key: 'heatmap.icebergMinAbsorbed', label: 'Minimum absorbed contracts', type: 'number', min: 1, max: 10000000, step: 1 },
          { key: 'heatmap.icebergMaxDistanceTicks', label: 'Maximum ticks from touch', type: 'number', min: 0, max: 50, step: 1 },
        ],
        note: 'Heuristic: repeated cycles where displayed size on one price/side is consumed by aggressive trades and then replenished within the refill window, with limited pulling. Blue ▼/▲ markers show inferred ask-side/bid-side icebergs; the number is cumulative contracts absorbed. Hidden iceberg quantities and participant identity are not published by Rithmic.',
      },
    ];
  }
  return [];
}

function renderSettingsUI() {
  if (!els.settingsBody) return;
  const schema = settingsSchemaForMode(state.mode);
  if (!schema.length) {
    els.settingsBody.innerHTML =
      '<div class="settings-note">Candle mode uses the existing one-minute chart with developing VPOC, VAH/VAL and per-session volume profiles.</div>';
    return;
  }
  els.settingsBody.innerHTML = schema
    .map(
      (group) =>
        `<div class="settings-group"><div class="settings-group-title">${group.title}</div>${group.fields
          .map((field) => buildSettingRow(field))
          .join('')}${group.note ? `<div class="settings-note">${group.note}</div>` : ''}</div>`,
    )
    .join('');
}

function handleSettingsChange(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const key = target.dataset.setting;
  if (!key) return;
  let value;
  if (target instanceof HTMLInputElement) {
    if (target.type === 'checkbox') value = target.checked;
    else if (target.type === 'number') value = Number(target.value);
    else value = target.value;
  } else if (target instanceof HTMLSelectElement) {
    const raw = target.value;
    value = raw !== '' && Number.isFinite(Number(raw)) && /(Ticks|ticks|bracketMinutes|maxSessions|valueAreaMethod|sessions|display|colorMode|source|profileColor|textColor|scaling|contrast)/.test(key)
      ? raw
      : raw;
    if (['footprint.ticksPerRow', 'footprint.historySessions', 'tpo.letterTicks', 'heatmap.bubbleWindowMs'].includes(key)) value = Number(raw);
  } else {
    return;
  }
  const previous = state.settings;
  const next = withSetting(key, value);
  state.settings = saveSettings(window.localStorage, next);
  if (state.mode === 'footprint') {
    const configChanged =
      previous.footprint.rotationTicks !== state.settings.footprint.rotationTicks ||
      previous.footprint.rotationMode !== state.settings.footprint.rotationMode ||
      previous.footprint.minLegTicks !== state.settings.footprint.minLegTicks ||
      previous.footprint.retracePct !== state.settings.footprint.retracePct ||
      previous.footprint.source !== state.settings.footprint.source ||
      previous.footprint.historySessions !== state.settings.footprint.historySessions;
    if (configChanged) {
      loadFootprintData();
    } else if (footprintRenderer) {
      footprintRenderer.setData({
        bars: state.footprint.bars,
        instrument: state.instrument,
        settings: state.settings,
        status: state.footprint.status,
        preserveView: true,
        mboIndex: state.footprint.mboIndex,
      });
      updateOverlays();
    }
    applyBarPeriodNote();
  } else if (state.mode === 'tpo') {
    recomputeTpoProfiles();
  } else if (state.mode === 'heatmap') {
    const historyChanged = previous.heatmap.historyMinutes !== state.settings.heatmap.historyMinutes;
    syncHeatmapControls();
    if (historyChanged) {
      loadHeatmapData({ preserveView: false });
    } else if (heatmapRenderer) {
      heatmapRenderer.setSettings(state.settings);
      updateModeStatus();
    }
    applyBarPeriodNote();
  }
}

function openSettingsPanel(open) {
  if (!els.settingsPanel || !els.settingsToggle) return;
  if (open && state.mbo.open) setMboPanelOpen(false);
  if (open && state.probabilities.open) setProbabilityPanelOpen(false);
  els.settingsPanel.hidden = !open;
  els.settingsToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) renderSettingsUI();
}

function initModeRenderers() {
  footprintRenderer = new FootprintChart(els.footprintCanvas, {
    onHover: (info) => showModeTooltip(info?.text ?? null),
  });
  tpoRenderer = new TpoChart(els.tpoCanvas, {
    onHover: (info) => showModeTooltip(info?.text ?? null),
  });
  heatmapRenderer = new HeatmapChart(els.heatmapCanvas, {
    onHover: (info) => showModeTooltip(info?.text ?? null),
    onViewChange: (info) => syncHeatmapControls({ followLive: info?.followLive }),
    onNeedHistory: (beforeMs) => requestHeatmapHistory(beforeMs),
  });
}

function startPing() {
  stopPing();
  state.pingTimer = setInterval(() => {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'ping' }));
    }
  }, 20000);
}

function stopPing() {
  if (state.pingTimer) {
    clearInterval(state.pingTimer);
    state.pingTimer = null;
  }
}

function scheduleReconnect() {
  if (state.wsTimer) clearTimeout(state.wsTimer);
  const delay = Math.min(10000, 500 * 2 ** Math.min(state.wsRetry, 5)) * (0.7 + Math.random() * 0.3);
  state.wsRetry += 1;
  state.wsTimer = setTimeout(connect, Math.round(delay));
}

function connect() {
  if (state.wsTimer) {
    clearTimeout(state.wsTimer);
    state.wsTimer = null;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
  state.ws = ws;

  ws.addEventListener('open', () => {
    if (state.ws !== ws) return;
    state.wsConnected = true;
    state.wsRetry = 0;
    document.body.classList.remove('ws-down');
    startPing();
    renderQuoteAndStatus();
    if (state.mode === 'footprint') {
      sendWs({ type: 'footprint-subscribe', ...footprintSubscribePayload() });
    } else if (state.mode === 'tpo') {
      sendWs({ type: 'tpo-subscribe' });
    } else if (state.mode === 'heatmap') {
      loadHeatmapData({ preserveView: true, silent: true });
    }
    if (state.mbo.open) sendWs({ type: 'mbo-subscribe', ...MBO_SUBSCRIBE_OPTIONS });
    void loadConditionalProbabilities();
  });

  ws.addEventListener('message', (event) => {
    if (state.ws !== ws) return;
    handleMessage(event.data);
  });

  ws.addEventListener('close', () => {
    if (state.ws !== ws) return;
    state.ws = null;
    state.wsConnected = false;
    stopPing();
    document.body.classList.add('ws-down');
    renderQuoteAndStatus();
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    if (state.ws !== ws) return;
    try {
      ws.close();
    } catch {
      // close handler drives reconnect
    }
  });
}

function boot() {
  state.settings = loadSettings(window.localStorage);
  initChart();
  initModeRenderers();
  applyBarPeriodNote();
  renderQuoteAndStatus();
  updateSessionBadge();
  if (els.modeSelect) {
    els.modeSelect.addEventListener('change', () => setMode(els.modeSelect.value));
  }
  if (els.settingsToggle) {
    els.settingsToggle.addEventListener('click', () => openSettingsPanel(els.settingsPanel?.hidden ?? true));
  }
  if (els.settingsClose) {
    els.settingsClose.addEventListener('click', () => openSettingsPanel(false));
  }
  if (els.mboToggle) {
    els.mboToggle.addEventListener('click', () => setMboPanelOpen(!state.mbo.open));
  }
  if (els.mboClose) {
    els.mboClose.addEventListener('click', () => setMboPanelOpen(false));
  }
  if (els.probToggle) {
    els.probToggle.addEventListener('click', () => setProbabilityPanelOpen(!state.probabilities.open));
  }
  if (els.probClose) {
    els.probClose.addEventListener('click', () => setProbabilityPanelOpen(false));
  }
  if (els.settingsReset) {
    els.settingsReset.addEventListener('click', () => {
      state.settings = saveSettings(window.localStorage, normalizeSettings(null));
      renderSettingsUI();
      syncHeatmapControls();
      if (state.mode === 'footprint') loadFootprintData();
      else if (state.mode === 'tpo') recomputeTpoProfiles();
      else if (state.mode === 'heatmap') loadHeatmapData({ preserveView: false });
      applyBarPeriodNote();
    });
  }
  if (els.settingsBody) {
    els.settingsBody.addEventListener('change', handleSettingsChange);
  }
  if (els.heatmapBrightness) {
    const applyBrightness = (commit) => {
      const value = Number(els.heatmapBrightness.value);
      if (!Number.isFinite(value)) return;
      state.settings = saveSettings(window.localStorage, withSetting('heatmap.brightness', value));
      syncHeatmapControls();
      if (heatmapRenderer) heatmapRenderer.setSettings(state.settings);
      if (commit) {
        renderSettingsUI();
        const panelInput = els.settingsBody?.querySelector('[data-setting="heatmap.brightness"]');
        if (panelInput instanceof HTMLInputElement) panelInput.value = String(state.settings.heatmap.brightness);
      }
    };
    els.heatmapBrightness.addEventListener('input', () => applyBrightness(false));
    els.heatmapBrightness.addEventListener('change', () => applyBrightness(true));
  }
  if (els.heatmapLive) {
    els.heatmapLive.addEventListener('click', () => {
      heatmapRenderer?.goLive();
      syncHeatmapControls({ followLive: true });
    });
  }
  if (els.heatmapPriceIn) {
    els.heatmapPriceIn.addEventListener('click', () => heatmapRenderer?.zoomPrice(1.25));
  }
  if (els.heatmapPriceOut) {
    els.heatmapPriceOut.addEventListener('click', () => heatmapRenderer?.zoomPrice(0.8));
  }
  if (els.heatmapTimeIn) {
    els.heatmapTimeIn.addEventListener('click', () => heatmapRenderer?.zoomTime(1 / 1.5));
  }
  if (els.heatmapTimeOut) {
    els.heatmapTimeOut.addEventListener('click', () => heatmapRenderer?.zoomTime(1.5));
  }
  const resizeModes = () => {
    if (state.mode === 'candle') scheduleValueAreaLabels();
    else scheduleModeRender();
  };
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(resizeModes);
    observer.observe(els.chart);
  }
  window.addEventListener('resize', resizeModes);
  let storedMode = 'candle';
  try {
    const rawMode = window.localStorage.getItem(MODE_STORAGE_KEY);
    if (rawMode === 'footprint' || rawMode === 'tpo' || rawMode === 'heatmap' || rawMode === 'candle') storedMode = rawMode;
  } catch {
    // ignore
  }
  els.chart.classList.add(`chart-mode-${storedMode}`);
  state.mode = storedMode;
  if (els.modeSelect) els.modeSelect.value = storedMode;
  applyBarPeriodNote();
  renderSettingsUI();
  syncHeatmapControls();
  void loadConditionalProbabilities();
  connect();
  if (storedMode !== 'candle') setMode(storedMode);
  setInterval(updateFeedMeta, 1000);
}

boot();
