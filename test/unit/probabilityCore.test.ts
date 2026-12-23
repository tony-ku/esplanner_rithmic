import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chartLabelHitKey,
  describeProbabilityStudy,
  evaluateReportRowHit,
} from '../../public/probability-core.js';

test('chartLabelHitKey maps only matching session-level labels', () => {
  assert.equal(chartLabelHitKey('eth-high'), 'ethHigh');
  assert.equal(chartLabelHitKey('eth-low'), 'ethLow');
  assert.equal(chartLabelHitKey('eth-mid'), 'ethMid');
  assert.equal(chartLabelHitKey('onvpoc'), 'ethPoc');
  assert.equal(chartLabelHitKey('ibh'), 'ibHigh');
  assert.equal(chartLabelHitKey('ibl'), 'ibLow');
  assert.equal(chartLabelHitKey('ib-2x-high'), 'ibHigh2x');
  assert.equal(chartLabelHitKey('ib-2x-low'), 'ibLow2x');
  assert.equal(chartLabelHitKey('prev-rth-close'), 'prevRthClose');
  assert.equal(chartLabelHitKey('rth-open'), null);
  assert.equal(chartLabelHitKey('prev-vah'), null);
  assert.equal(chartLabelHitKey(undefined), null);
});

test('evaluateReportRowHit handles single, or and and rows', () => {
  const touched = { ibHigh: true, ibLow: false, ethHigh: true, ethLow: true, prevRthVah: false };
  assert.equal(evaluateReportRowHit(['ibHigh'], 'single', touched), true);
  assert.equal(evaluateReportRowHit(['ibLow'], 'single', touched), false);
  assert.equal(evaluateReportRowHit(['ibHigh', 'ibLow'], 'or', touched), true);
  assert.equal(evaluateReportRowHit(['ibHigh', 'ibLow'], 'and', touched), false);
  assert.equal(evaluateReportRowHit(['ethHigh', 'ethLow'], 'and', touched), true);
  assert.equal(evaluateReportRowHit(['prevRthVah', 'prevRthVal'], 'or', touched), false);
  assert.equal(evaluateReportRowHit([], 'or', touched), false);
  assert.equal(evaluateReportRowHit(['ibHigh'], 'single', null), false);
});

test('describeProbabilityStudy summarizes date, phase and regime', () => {
  assert.equal(
    describeProbabilityStudy({
      phase: 'live',
      rthSessionDate: '2026-12-17',
      regime: 'in_value',
    }),
    'RTH 2026-12-17 · RTH live · Regime: In Value',
  );
  assert.equal(
    describeProbabilityStudy({
      phase: 'pre',
      rthSessionDate: '2026-12-18',
      regime: null,
    }),
    'RTH 2026-12-18 · Pre-RTH (ETH) · Regime pending RTH open',
  );
  assert.match(describeProbabilityStudy({ phase: 'post', regime: 'gap_up' }), /RTH closed · Regime: Gap Up/);
  assert.match(describeProbabilityStudy(null), /Waiting/);
});
