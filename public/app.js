import {
  buildQuoteView,
  buildVpocStepSeries,
  describeValueArea,
  formatCT,
  formatPriceValue,
  formatVolume,
  mapStatus,
  planValueAreaLabels,
  planVpocExtension,
  sessionForEpoch,
} from './chart-core.js';

const els = {
  chart: document.getElementById('chart'),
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
  chartEmptySub: document.getElementById('chart-empty-sub'),
  tooltip: document.getElementById('ohlc-tooltip'),
  staleBanner: document.getElementById('stale-banner'),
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
};

let chart;
let candleSeries;
let volumeSeries;
let vpocStepSeries = null;
let lastVpocStepData = [];
let lastPriceLine = null;
let vpocLine = null;
let vpocLinePrice = null;
let vpocLineTitle = null;
let valueAreaLabelRaf = 0;

const VPOC_COLOR = '#ffd400';

function initChart() {
  chart = LightweightCharts.createChart(els.chart, {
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

  // Developing VPOC: yellow step-function line tracing how the VPOC moved.
  vpocStepSeries = chart.addLineSeries({
    color: VPOC_COLOR,
    lineWidth: 2,
    lineType: LightweightCharts.LineType.WithSteps,
    priceScaleId: 'right',
    priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
    lastValueVisible: false,
    priceLineVisible: false,
    crosshairMarkerVisible: false,
  });

  chart.timeScale().subscribeVisibleLogicalRangeChange(() => scheduleValueAreaLabels());

  chart.subscribeCrosshairMove((param) => {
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
  vpocStepSeries?.applyOptions({ priceFormat });
  applyValueArea();
}

function applyBarPeriodNote() {
  const period = state.barPeriod;
  if (!Number.isFinite(period) || period <= 0) return;
  const label = period % 60 === 0 ? `${period / 60}m` : `${period}s`;
  els.chartNote.textContent = `${label} · CT`;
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
}

function updateOverlays() {
  const hasBars = state.sortedTimes.length > 0;
  els.chartEmpty.hidden = hasBars;
  if (!hasBars) {
    if (state.providerStatus && state.providerStatus.state === 'live') {
      els.chartEmptySub.textContent = 'Live feed connected — waiting for trades';
    } else if (state.providerStatus) {
      els.chartEmptySub.textContent = state.providerStatus.detail || 'Connecting to the local feed';
    } else {
      els.chartEmptySub.textContent = 'Connecting to the local feed';
    }
  }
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

function applyVpocSteps() {
  if (!vpocStepSeries) return;
  const va = state.valueArea;
  const data =
    va && va.vpoc !== null && va.vpoc !== undefined
      ? buildVpocStepSeries({
          history: va.vpocHistory,
          barTimes: state.sortedTimes,
          barPeriodSec: state.barPeriod,
          sessionStartMs: va.sessionStartMs,
          sessionEndMs: va.sessionEndMs,
        })
      : [];
  if (vpocStepDataEqual(data, lastVpocStepData)) return;
  lastVpocStepData = data;
  vpocStepSeries.setData(data);
}

function scheduleValueAreaLabels() {
  if (valueAreaLabelRaf) return;
  valueAreaLabelRaf = window.requestAnimationFrame(() => {
    valueAreaLabelRaf = 0;
    updateValueAreaLabels();
  });
}

function updateValueAreaLabels() {
  if (!els.vaLabels || !candleSeries) return;
  const va = state.valueArea;
  if (!va) {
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
  if (lastVpocStepData.length > 0) {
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

  const yVah =
    va.vah !== null && va.vah !== undefined && Number.isFinite(Number(va.vah))
      ? candleSeries.priceToCoordinate(Number(va.vah))
      : null;
  const yVal =
    va.val !== null && va.val !== undefined && Number.isFinite(Number(va.val))
      ? candleSeries.priceToCoordinate(Number(va.val))
      : null;
  const layouts = planValueAreaLabels({
    vah: va.vah,
    val: va.val,
    yVah,
    yVal,
    height,
    precision,
    partial: va.complete === false,
  });
  const title = describeValueArea(va);
  for (const item of layouts) {
    const div = document.createElement('div');
    div.className = `va-label va-${item.kind}`;
    div.textContent = item.text;
    div.style.top = `${item.y}px`;
    div.style.right = `${Math.max(56, scaleWidth + 10)}px`;
    if (title) div.title = title;
    nodes.push(div);
  }
  els.vaLabels.replaceChildren(...nodes);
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

function applyStatePayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.instrument) {
    state.instrument = payload.instrument;
    applyInstrument();
  }
  state.lastTrade = payload.lastTrade || null;
  state.quote = payload.quote || null;
  state.providerStatus = payload.status || null;
  state.valueArea = payload.valueArea || null;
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
  renderQuoteAndStatus();
}

function handleSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  state.instrument = snapshot.instrument || null;
  state.lastTrade = snapshot.lastTrade || null;
  state.quote = snapshot.quote || null;
  state.providerStatus = snapshot.status || null;
  state.valueArea = snapshot.valueArea || null;
  if (Number.isFinite(Number(snapshot.barPeriod))) state.barPeriod = Number(snapshot.barPeriod);
  if (Number.isFinite(Number(snapshot.serverTime))) state.serverTime = Number(snapshot.serverTime);
  if (Number.isFinite(Number(snapshot.seq))) state.lastSnapshotSeq = Number(snapshot.seq);
  if (state.instrument) applyInstrument();
  applyBarPeriodNote();
  resetBars(snapshot.bars || []);
  updatePriceLine();
  applyValueArea();
  renderQuoteAndStatus();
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
  }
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
  initChart();
  applyBarPeriodNote();
  renderQuoteAndStatus();
  updateSessionBadge();
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => scheduleValueAreaLabels());
    observer.observe(els.chart);
  }
  window.addEventListener('resize', scheduleValueAreaLabels);
  setInterval(updateFeedMeta, 1000);
  connect();
}

boot();
