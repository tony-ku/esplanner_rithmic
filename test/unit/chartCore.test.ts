import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQuoteView,
  buildVpocStepSeries,
  buildVwapSeries,
  computeChange,
  describePreviousValueArea,
  describeValueArea,
  formatCT,
  formatCTDateTime,
  formatPercent,
  formatPriceValue,
  formatSignedPrice,
  formatVolume,
  layoutLabelEntries,
  mapStatus,
  planRightAxisStub,
  planSessionLevelLabels,
  planValueAreaLabels,
  planValueAreaOverlayLabels,
  planVpocExtension,
  sessionBandsFromTimes,
  sessionForEpoch,
} from '../../public/chart-core.js';

test('formatCT renders America/Chicago time across DST', () => {
  // 2026-01-15 14:30:05 UTC = 08:30:05 CST
  assert.equal(formatCT(Date.UTC(2026, 0, 15, 14, 30, 5) / 1000, true), '08:30:05');
  assert.equal(formatCT(Date.UTC(2026, 0, 15, 14, 30, 5) / 1000, false), '08:30');
  // 2026-07-15 13:30:05 UTC = 08:30:05 CDT
  assert.equal(formatCT(Date.UTC(2026, 6, 15, 13, 30, 5) / 1000, true), '08:30:05');
  // Midnight CT is 00:xx, never 24:xx
  assert.equal(formatCT(Date.UTC(2026, 0, 15, 6, 5, 0) / 1000, true), '00:05:00');
  assert.equal(formatCT(Number.NaN), '—');
  assert.equal(formatCTDateTime(Date.UTC(2026, 0, 15, 14, 30, 5) / 1000), '01/15 08:30');
  assert.equal(formatCTDateTime(Date.UTC(2026, 6, 15, 13, 30, 5) / 1000), '07/15 08:30');
  assert.equal(formatCTDateTime(Number.NaN), '—');
});

test('sessionForEpoch classifies ETH, RTH, break and weekend windows in CT', () => {
  const ct = (iso: string) => Date.parse(iso) / 1000;
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T14:30:00Z')), { key: 'rth', label: 'RTH · Day Session' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T21:59:00Z')), { key: 'rth', label: 'RTH · Day Session' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T22:00:00Z')), { key: 'closed', label: 'Closed · Globex Break' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T22:59:00Z')), { key: 'closed', label: 'Closed · Globex Break' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T23:00:00Z')), { key: 'eth', label: 'ETH · Overnight' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T14:29:00Z')), { key: 'eth', label: 'ETH · Overnight' });
  // Friday after 16:00 CT and all day Saturday are closed; Sunday 17:00 CT starts ETH.
  assert.deepEqual(sessionForEpoch(ct('2026-01-16T22:00:00Z')), { key: 'closed', label: 'Closed · Weekend' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-17T18:00:00Z')), { key: 'closed', label: 'Closed · Weekend' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-18T22:59:00Z')), { key: 'closed', label: 'Closed · Weekend' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-18T23:00:00Z')), { key: 'eth', label: 'ETH · Overnight' });
  assert.deepEqual(sessionForEpoch(undefined), { key: 'unknown', label: '—' });
});

test('formatters handle valid and missing values', () => {
  assert.equal(formatPriceValue(7070.25, 2), '7070.25');
  assert.equal(formatPriceValue(null, 2), '—');
  assert.equal(formatSignedPrice(6.5, 2), '+6.50');
  assert.equal(formatSignedPrice(-6.5, 2), '-6.50');
  assert.equal(formatSignedPrice(0, 2), '0.00');
  assert.equal(formatPercent(0.09), '+0.09%');
  assert.equal(formatPercent(-1.2), '-1.20%');
  assert.equal(formatVolume(1234567), '1,234,567');
  assert.equal(formatVolume(undefined), '—');
});

test('computeChange prefers Rithmic net change and falls back to first bar open', () => {
  const fromRithmic = computeChange(
    { price: 7070.25, netChange: 6.5, percentChange: 0.09 },
    7000,
    7069,
  );
  assert.deepEqual(fromRithmic, { lastPrice: 7070.25, abs: 6.5, pct: 0.09, baseline: 'rithmic' });

  const fromBar = computeChange({ price: 7070.25 }, 7000, 7069);
  assert.equal(fromBar?.baseline, 'chart');
  assert.equal(fromBar?.abs, 70.25);
  assert.ok(Math.abs((fromBar?.pct ?? 0) - (70.25 / 7000) * 100) < 1e-9);

  const barOnly = computeChange(null, 7000, 7069);
  assert.equal(barOnly?.lastPrice, 7069);
  assert.equal(barOnly?.abs, 69);

  assert.equal(computeChange(null, undefined, undefined), null);
});

test('buildQuoteView computes quote strip values and spread ticks', () => {
  const instrument = { pricePrecision: 2, tickSize: 0.25 };
  const view = buildQuoteView({
    lastTrade: { price: 7070.25, cumulativeVolume: 12345, vwap: 7069.5, netChange: 6.5, percentChange: 0.09 },
    quote: {
      bid: { price: 7070, size: 12 },
      ask: { price: 7070.25, size: 8 },
    },
    instrument,
    firstOpen: 7000,
    lastBarClose: 7070,
  });
  assert.equal(view.last, '7070.25');
  assert.equal(view.lastClass, 'up');
  assert.equal(view.changeText, '+6.50 (+0.09%)');
  assert.equal(view.bid, '7070.00');
  assert.equal(view.bidSize, 'size 12');
  assert.equal(view.ask, '7070.25');
  assert.equal(view.askSize, 'size 8');
  assert.equal(view.spread, '0.25');
  assert.equal(view.spreadTicks, '1 tick');
  assert.equal(view.volume, '12,345');
  assert.equal(view.vwap, 'VWAP 7069.50');

  const empty = buildQuoteView({ lastTrade: null, quote: null, instrument, firstOpen: undefined, lastBarClose: undefined });
  assert.equal(empty.last, '—');
  assert.equal(empty.bid, '—');
  assert.equal(empty.spread, '—');
  assert.equal(empty.volume, '—');
});

test('planValueAreaLabels emits labels only, merges equal VAH/VAL and avoids overlap/out-of-range', () => {
  const both = planValueAreaLabels({ vah: 7115, val: 7108, yVah: 100, yVal: 250, height: 400, precision: 2 });
  assert.deepEqual(both.map((l) => l.text), ['VAH 7115.00', 'VAL 7108.00']);
  assert.equal(both[0].y, 100);
  assert.equal(both[1].y, 250);

  const merged = planValueAreaLabels({ vah: 7112.5, val: 7112.5, yVah: 180, yVal: 182, height: 400, precision: 2 });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].kind, 'both');
  assert.equal(merged[0].text, 'VAH/VAL 7112.50');
  assert.equal(merged[0].y, 181);

  const tight = planValueAreaLabels({ vah: 7115, val: 7114.75, yVah: 200, yVal: 204, height: 400, precision: 2, minGap: 14 });
  assert.equal(tight.length, 2);
  assert.ok(tight[1].y - tight[0].y >= 14 - 0.11);

  const outOfRange = planValueAreaLabels({ vah: 7200, val: 7108, yVah: null, yVal: 250, height: 400, precision: 2 });
  assert.deepEqual(outOfRange.map((l) => l.text), ['VAL 7108.00']);

  const partial = planValueAreaLabels({ vah: 7115, val: 7108, yVah: 100, yVal: 250, height: 400, precision: 2, partial: true });
  assert.deepEqual(partial.map((l) => l.text), ['VAH 7115.00*', 'VAL 7108.00*']);

  assert.deepEqual(planValueAreaLabels({ vah: null, val: null, yVah: null, yVal: null, height: 400 }), []);
});

test('planValueAreaOverlayLabels combines current VAH/VAL with previous VPOC/VAH/VAL and avoids collisions', () => {
  const labels = planValueAreaOverlayLabels({
    vah: 7115,
    val: 7108,
    yVah: 100,
    yVal: 260,
    previous: { vpoc: 7110, vah: 7114, val: 7105, complete: true },
    yPrevious: { vpoc: 180, vah: 104, val: 280 },
    height: 400,
    precision: 2,
  });
  assert.deepEqual(labels.map((l) => l.text), [
    'VAH 7115.00',
    'prev VAH 7114.00',
    'prev VPOC 7110.00',
    'VAL 7108.00',
    'prev VAL 7105.00',
  ]);
  assert.ok(labels[1].y - labels[0].y >= 14 - 0.11);
  assert.ok(labels[2].y - labels[1].y >= 14 - 0.11);

  const mergedPrevious = planValueAreaOverlayLabels({
    vah: null,
    val: null,
    yVah: null,
    yVal: null,
    previous: { vpoc: 7000, vah: 7001.5, val: 7001.5, complete: false },
    yPrevious: { vpoc: 160, vah: 120, val: 122 },
    height: 400,
    precision: 2,
  });
  assert.deepEqual(mergedPrevious.map((l) => ({ kind: l.kind, text: l.text })), [
    { kind: 'prev-both', text: 'prev VAH/VAL 7001.50*' },
    { kind: 'prev-vpoc', text: 'prev VPOC 7000.00*' },
  ]);

  const hidden = planValueAreaOverlayLabels({
    vah: null,
    val: null,
    yVah: null,
    yVal: null,
    previous: { vpoc: 7000, vah: 7010, val: 6990, complete: true },
    yPrevious: { vpoc: 200, vah: null, val: 450 },
    height: 400,
    precision: 2,
  });
  assert.deepEqual(hidden.map((l) => l.text), ['prev VPOC 7000.00']);
});

test('planSessionLevelLabels formats ETH, Full VWAP, RTH and IB labels with collision handling and hidden off-range values', () => {
  const sessionLevels = {
    eth: {
      complete: true,
      high: 7010,
      low: 6990,
      mid: 7000,
      poc: 7002,
    },
    rth: {
      complete: false,
      open: 7001,
      high: 7012,
      low: 6998,
      mid: 7005,
      close: 7011,
      vwap: 7006.5,
      ibh: 7008,
      ibl: 6999,
      ibRange: 9,
      ibHigh2x: 7017,
      ibLow2x: 6970,
    },
    fullVwap: { complete: true, value: 7004.25 },
  };
  // Price coordinate: map price directly to y = 500 - (price - 6980) * 10 (some off-scale).
  const priceToY = (price: number) => 500 - (price - 6980) * 10;
  const labels = planSessionLevelLabels({
    ...sessionLevels,
    priceToY,
    height: 500,
    precision: 2,
  });
  const texts = labels.map((label: any) => label.text);
  assert.ok(texts.includes('ETH HIGH 7010.00'));
  assert.ok(texts.includes('ETH LOW 6990.00'));
  assert.ok(texts.includes('ETH MID 7000.00'));
  assert.ok(texts.includes('ONVPOC 7002.00'));
  assert.ok(texts.includes('FULL VWAP 7004.25'));
  assert.ok(texts.includes('RTH OPEN 7001.00*'));
  assert.ok(texts.includes('RTH HIGH 7012.00*'));
  assert.ok(texts.includes('RTH LOW 6998.00*'));
  assert.ok(texts.includes('RTH MID 7005.00*'));
  assert.ok(!texts.some((text: string) => text.startsWith('RTH CLOSE')));
  assert.ok(texts.includes('RTH VWAP 7006.50*'));
  assert.ok(texts.includes('IBH 7008.00*'));
  assert.ok(texts.includes('IBL 6999.00*'));
  assert.ok(texts.includes('2xIBH 7017.00*'));
  // 6970 maps to y=600, outside the 500px chart.
  assert.ok(!texts.includes('2xIBL 6970.00*'));
  // Collision-nudged labels stay separated.
  for (let i = 1; i < labels.length; i += 1) {
    assert.ok(labels[i].y - labels[i - 1].y >= 14 - 0.11);
  }
  const groups = new Set(labels.map((label: any) => label.group));
  assert.ok(groups.has('eth'));
  assert.ok(groups.has('rth'));
  assert.ok(groups.has('full'));
  assert.ok(groups.has('ib'));

  // Zero-range IB hides the 2x labels; RTH null hides all RTH/IB labels during ETH.
  const zeroRange = planSessionLevelLabels({
    rth: { ...sessionLevels.rth, ibRange: 0, ibHigh2x: 7008, ibLow2x: 6999 },
    priceToY,
    height: 500,
  });
  assert.ok(!zeroRange.some((label: any) => label.kind.startsWith('ib-2x')));
  const ethOnly = planSessionLevelLabels({
    eth: sessionLevels.eth,
    fullVwap: sessionLevels.fullVwap,
    rth: null,
    priceToY,
    height: 500,
  });
  assert.ok(ethOnly.every((label: any) => !label.kind.startsWith('rth-') && label.group !== 'ib'));

  // Merged layout keeps session labels clear of existing VAH/VAL labels.
  const merged = layoutLabelEntries(
    [
      { kind: 'vah', group: null, price: 7010, y: 300, text: 'VAH 7010.00' },
      ...labels,
    ],
    500,
    14,
    4,
  );
  for (let i = 1; i < merged.length; i += 1) {
    assert.ok(merged[i].y - merged[i - 1].y >= 14 - 0.11);
  }
});

test('sessionBandsFromTimes groups consecutive bars into ETH/RTH/Closed bands', () => {
  const at = (iso: string) => Date.parse(iso) / 1000;
  const times = [
    at('2026-01-15T14:28:00Z'), // 08:28 CT ETH
    at('2026-01-15T14:29:00Z'), // 08:29 CT ETH
    at('2026-01-15T14:30:00Z'), // 08:30 CT RTH
    at('2026-01-15T14:31:00Z'), // 08:31 CT RTH
    at('2026-01-15T22:00:00Z'), // 16:00 CT closed
    at('2026-01-15T23:00:00Z'), // 17:00 CT ETH
  ];
  const bands = sessionBandsFromTimes(times);
  assert.deepEqual(
    bands.map((band: any) => ({ kind: band.kind, first: band.firstTime, last: band.lastTime })),
    [
      { kind: 'eth', first: times[0], last: times[1] },
      { kind: 'rth', first: times[2], last: times[3] },
      { kind: 'closed', first: times[4], last: times[4] },
      { kind: 'eth', first: times[5], last: times[5] },
    ],
  );
  assert.deepEqual(sessionBandsFromTimes([]), []);
});

test('buildVwapSeries aligns minute RTH VWAP points to bars, clips to session and carries quiet bars', () => {
  const sessionStart = Date.UTC(2026, 1, 17, 14, 30, 0);
  const sessionEnd = Date.UTC(2026, 1, 17, 22, 0, 0);
  const s = sessionStart / 1000;
  const points = [
    { time: s + 15, value: 7000.5 },
    { time: s + 60, value: 7001 },
    { time: s + 125, value: 7002 },
  ];
  const bars = [s - 60, s, s + 60, s + 120, s + 180, sessionEnd / 1000];
  assert.deepEqual(
    buildVwapSeries({
      points,
      barTimes: bars,
      barPeriodSec: 60,
      sessionStartMs: sessionStart,
      sessionEndMs: sessionEnd,
    }),
    [
      { time: s, value: 7000.5 },
      { time: s + 60, value: 7001 },
      { time: s + 120, value: 7002 },
      { time: s + 180, value: 7002 },
    ],
  );

  // With 5-minute bars, each bar samples the last point up to the end of that bar.
  const fiveMinute = buildVwapSeries({
    points: [
      { time: s, value: 7000 },
      { time: s + 240, value: 7010 },
      { time: s + 300, value: 7020 },
    ],
    barTimes: [s, s + 300],
    barPeriodSec: 300,
    sessionStartMs: sessionStart,
    sessionEndMs: sessionEnd,
  });
  assert.deepEqual(fiveMinute, [
    { time: s, value: 7010 },
    { time: s + 300, value: 7020 },
  ]);
  assert.deepEqual(buildVwapSeries({ points: [], barTimes: bars }), []);
  assert.deepEqual(buildVwapSeries({ points, barTimes: [] }), []);
});

test('buildVpocStepSeries carries VPOC forward in step data, collapses intra-bar changes and clips to session', () => {
  const sessionStart = Date.UTC(2026, 11, 17, 14, 30, 0);
  const sessionEnd = Date.UTC(2026, 11, 17, 22, 0, 0);
  const s = sessionStart / 1000;
  const bars = [s - 60, s, s + 60, s + 120, s + 180, sessionEnd / 1000];
  const data = buildVpocStepSeries({
    barTimes: bars,
    barPeriodSec: 60,
    sessionStartMs: sessionStart,
    sessionEndMs: sessionEnd,
    history: [
      { timeMs: sessionStart + 30_000, price: 7000 },
      { timeMs: sessionStart + 60_000 + 5_000, price: 7001 },
      { timeMs: sessionStart + 120_000 + 20_000, price: 7000.5 },
      { timeMs: sessionStart + 120_000 + 40_000, price: 7002 },
    ],
  });
  assert.deepEqual(data, [
    { time: s, value: 7000 },
    { time: s + 60, value: 7001 },
    { time: s + 120, value: 7002 },
    { time: s + 180, value: 7002 },
  ]);

  const lateStart = buildVpocStepSeries({
    history: [{ timeMs: sessionStart + 60_000, price: 7001 }],
    barTimes: [s, s + 60, s + 120],
    sessionStartMs: sessionStart,
    sessionEndMs: sessionEnd,
  });
  assert.deepEqual(lateStart, [
    { time: s + 60, value: 7001 },
    { time: s + 120, value: 7001 },
  ]);

  assert.deepEqual(buildVpocStepSeries({ history: [], barTimes: bars }), []);
  assert.deepEqual(buildVpocStepSeries({ history: [{ timeMs: sessionStart, price: 7000 }], barTimes: [] }), []);
});

test('planRightAxisStub places a short marker immediately left of the price scale', () => {
  assert.deepEqual(planRightAxisStub({ y: 220, width: 1000, scaleWidth: 140, height: 700 }), {
    left: 842,
    top: 220,
    width: 18,
  });
  assert.deepEqual(
    planRightAxisStub({ y: 220, width: 1000, scaleWidth: 140, height: 700, length: 10 }),
    { left: 850, top: 220, width: 10 },
  );
  // Very narrow plot: the stub shrinks instead of crossing the scale margin.
  assert.deepEqual(planRightAxisStub({ y: 50, width: 100, scaleWidth: 90, height: 100 }), {
    left: 2,
    top: 50,
    width: 8,
  });
  assert.equal(planRightAxisStub({ y: 220, width: 1000, scaleWidth: 140, height: 700, margin: 2 })?.left, 842);
  assert.equal(planRightAxisStub({ y: -5, width: 1000, scaleWidth: 140, height: 700 }), null);
  assert.equal(planRightAxisStub({ y: 720, width: 1000, scaleWidth: 140, height: 700 }), null);
  assert.equal(planRightAxisStub({ y: null, width: 1000, scaleWidth: 140, height: 700 }), null);
  assert.equal(planRightAxisStub({ y: 220, width: 1000, scaleWidth: 140, height: 700, length: 0 }), null);
  assert.equal(planRightAxisStub({ y: 220, width: 100, scaleWidth: 100, height: 700 }), null);
});

test('planVpocExtension draws only from the latest VPOC point to the right price scale', () => {
  assert.deepEqual(
    planVpocExtension({ y: 120, xStart: 640, width: 1000, scaleWidth: 60, height: 500 }),
    { left: 640, top: 120, width: 300 },
  );
  assert.equal(planVpocExtension({ y: null, xStart: 640, width: 1000, scaleWidth: 60, height: 500 }), null);
  assert.equal(planVpocExtension({ y: 120, xStart: null, width: 1000, scaleWidth: 60, height: 500 }), null);
  assert.equal(planVpocExtension({ y: 120, xStart: 950, width: 1000, scaleWidth: 60, height: 500 }), null);
  assert.equal(planVpocExtension({ y: -4, xStart: 640, width: 1000, scaleWidth: 60, height: 500 }), null);
  assert.equal(planVpocExtension({ y: 120, xStart: -2, width: 1000, scaleWidth: 60, height: 500 }), null);
  assert.equal(planVpocExtension({ y: 120, xStart: 640, width: 700, scaleWidth: 60, height: 500 }), null);
});

test('describeValueArea includes session, phase and completeness', () => {
  const start = Date.UTC(2026, 11, 17, 14, 30, 0);
  const end = Date.UTC(2026, 11, 17, 22, 0, 0);
  const text = describeValueArea({
    sessionDate: '2026-12-17',
    sessionStartMs: start,
    sessionEndMs: end,
    phase: 'frozen',
    complete: false,
    source: 'rithmic-profile',
  });
  assert.match(text, /RTH 2026-12-17/);
  assert.match(text, /08:30–16:00 CT/);
  assert.match(text, /frozen/);
  assert.match(text, /partial session/);
  assert.match(text, /rithmic-profile/);
  assert.equal(describeValueArea(null), '');

  const evening = describeValueArea({
    sessionKind: 'evening',
    sessionDate: '2026-12-17',
    sessionStartMs: Date.UTC(2026, 11, 17, 23, 0, 0),
    sessionEndMs: Date.UTC(2026, 11, 18, 14, 30, 0),
    phase: 'empty',
    complete: false,
    source: 'live',
  });
  assert.match(evening, /Evening 2026-12-17/);
  assert.match(evening, /17:00–08:30 CT/);
  assert.match(evening, /waiting for trades/);
  assert.doesNotMatch(evening, /partial session/);

  const between = describeValueArea({ phase: 'between', complete: false, source: 'live' });
  assert.match(between, /between sessions/);

  const previous = describePreviousValueArea({
    sessionKind: 'rth',
    sessionDate: '2026-12-16',
    sessionStartMs: Date.UTC(2026, 11, 16, 14, 30, 0),
    sessionEndMs: Date.UTC(2026, 11, 16, 22, 0, 0),
    complete: false,
    source: 'rithmic-profile+ticks',
  });
  assert.match(previous, /Prior RTH 2026-12-16/);
  assert.match(previous, /08:30–16:00 CT/);
  assert.match(previous, /partial session/);
  assert.match(previous, /rithmic-profile\+ticks/);
  assert.equal(describePreviousValueArea(null), '');
});

test('mapStatus covers all provider states and browser disconnect override', () => {
  assert.equal(mapStatus({ wsConnected: false, status: { state: 'live' } }).label, 'DISCONNECTED');
  assert.equal(mapStatus({ wsConnected: true, status: { state: 'live' } }).className, 'status-ok');
  assert.equal(mapStatus({ wsConnected: true, status: { state: 'live' } }).banner, null);
  const degraded = mapStatus({
    wsConnected: true,
    status: { state: 'degraded', detail: 'History unavailable', error: { message: 'History failed' } },
  });
  assert.equal(degraded.label, 'DEGRADED');
  assert.match(degraded.banner, /Degraded/);
  assert.match(degraded.banner, /History unavailable/);
  assert.equal(mapStatus({ wsConnected: true, status: { state: 'auth_failed', error: { message: 'bad login' } } }).className, 'status-err');
  assert.equal(mapStatus({ wsConnected: true, status: { state: 'displaced' } }).label, 'DISPLACED');
  assert.equal(mapStatus({ wsConnected: true, status: { state: 'reconnecting' } }).label, 'RECONNECTING');
  assert.equal(mapStatus({ wsConnected: true, status: null }).label, 'CONNECTING');
});
