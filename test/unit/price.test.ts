import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decimalsForTickSize,
  formatPrice,
  normalizePrice,
  priceToTicks,
  tickGridDistance,
  ticksToPrice,
} from '../../src/domain/price.js';

test('decimalsForTickSize handles common futures tick sizes', () => {
  assert.equal(decimalsForTickSize(0.25), 2);
  assert.equal(decimalsForTickSize(0.5), 1);
  assert.equal(decimalsForTickSize(0.01), 2);
  assert.equal(decimalsForTickSize(0.05), 2);
  assert.equal(decimalsForTickSize(0.0001), 4);
  assert.equal(decimalsForTickSize(0.00001), 5);
  assert.equal(decimalsForTickSize(1), 0);
  assert.equal(decimalsForTickSize(-1), 2);
});

test('tick conversion normalizes floating-point artifacts', () => {
  assert.equal(priceToTicks(7070.25, 0.25), 28281);
  assert.equal(ticksToPrice(28281, 0.25), 7070.25);
  assert.equal(normalizePrice(4151.900000000001, 0.1), 4151.9);
  assert.ok(tickGridDistance(4151.900000000001, 0.1) < 1e-6);
  assert.ok(Math.abs(tickGridDistance(7070.3, 0.25) - 0.2) < 1e-9);
  assert.throws(() => priceToTicks(Number.NaN, 0.25));
  assert.throws(() => priceToTicks(10, 0));
});

test('formatPrice handles invalid values', () => {
  assert.equal(formatPrice(7070.25, 2), '7070.25');
  assert.equal(formatPrice(undefined, 2), '—');
  assert.equal(formatPrice(Number.NaN, 2), '—');
});
