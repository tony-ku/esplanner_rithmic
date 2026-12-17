import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQuoteView,
  computeChange,
  formatCT,
  formatPercent,
  formatPriceValue,
  formatSignedPrice,
  formatVolume,
  mapStatus,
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
});

test('sessionForEpoch classifies CT day, break and overnight windows', () => {
  const ct = (iso: string) => Date.parse(iso) / 1000;
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T14:30:00Z')), { key: 'rth', label: 'RTH · Day Session' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T21:59:00Z')), { key: 'rth', label: 'RTH · Day Session' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T22:00:00Z')), { key: 'closed', label: 'Closed · Globex Break' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T22:59:00Z')), { key: 'closed', label: 'Closed · Globex Break' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T23:00:00Z')), { key: 'on', label: 'ON · Evening / Overnight' });
  assert.deepEqual(sessionForEpoch(ct('2026-01-15T14:29:00Z')), { key: 'on', label: 'ON · Evening / Overnight' });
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
