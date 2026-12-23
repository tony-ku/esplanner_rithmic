import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AXIS_LABEL_COLORS,
  AXIS_LABEL_FONT_SIZE,
  AXIS_LABEL_MARGIN,
  AXIS_LABEL_MIN_GAP,
  FULL_VWAP_BLUE,
  axisLabelColors,
  createPriceAxisLabelPrimitive,
  planPriceAxisLabels,
  strikeThroughText,
} from '../../public/axis-labels.js';

test('axis label palette maps every right-edge label group and hit state', () => {
  assert.equal(AXIS_LABEL_FONT_SIZE, 12);
  assert.equal(AXIS_LABEL_COLORS.fullVwap.back, FULL_VWAP_BLUE);
  assert.equal(FULL_VWAP_BLUE, '#4da3ff');
  assert.equal(axisLabelColors({ kind: 'vpoc' }), AXIS_LABEL_COLORS.vpoc);
  assert.equal(axisLabelColors({ kind: 'vah' }), AXIS_LABEL_COLORS.valueArea);
  assert.equal(axisLabelColors({ kind: 'val' }), AXIS_LABEL_COLORS.valueArea);
  assert.equal(axisLabelColors({ kind: 'both' }), AXIS_LABEL_COLORS.valueArea);
  assert.equal(axisLabelColors({ kind: 'prev-vpoc' }), AXIS_LABEL_COLORS.previousVpoc);
  assert.equal(axisLabelColors({ kind: 'prev-vah' }), AXIS_LABEL_COLORS.previousValueArea);
  assert.equal(axisLabelColors({ kind: 'prev-val' }), AXIS_LABEL_COLORS.previousValueArea);
  assert.equal(axisLabelColors({ kind: 'prev-both' }), AXIS_LABEL_COLORS.previousValueArea);
  for (const kind of ['eth-high', 'eth-low', 'eth-mid', 'onvpoc']) {
    assert.equal(axisLabelColors({ kind, group: 'eth' }), AXIS_LABEL_COLORS.eth);
  }
  assert.equal(axisLabelColors({ kind: 'full-vwap', group: 'full' }), AXIS_LABEL_COLORS.fullVwap);
  assert.equal(axisLabelColors({ kind: 'rth-vwap', group: 'rth' }), AXIS_LABEL_COLORS.rthVwap);
  for (const kind of ['rth-open', 'rth-high', 'rth-low', 'rth-mid', 'rth-close']) {
    assert.equal(axisLabelColors({ kind, group: 'rth' }), AXIS_LABEL_COLORS.rth);
  }
  for (const kind of ['ibh', 'ibl', 'ib-2x-high', 'ib-2x-low']) {
    assert.equal(axisLabelColors({ kind, group: 'ib' }), AXIS_LABEL_COLORS.ib);
  }
  // Hit state overrides group colors, including ETH/IB targets tracked by the RTH study.
  assert.equal(
    axisLabelColors({ kind: 'eth-high', group: 'eth', hit: true }),
    AXIS_LABEL_COLORS.hit,
  );
  assert.equal(
    axisLabelColors({ kind: 'ib-2x-low', group: 'ib', hit: true }),
    AXIS_LABEL_COLORS.hit,
  );
  assert.equal(axisLabelColors(null), AXIS_LABEL_COLORS.valueArea);
});

test('strikeThroughText overlays a strike on every character and preserves the label', () => {
  const text = 'IB 7413.75*';
  const struck = strikeThroughText(text);
  assert.equal(struck.replace(/\u0336/g, ''), text);
  assert.equal([...struck].filter((char) => char === '\u0336').length, text.length);
  assert.equal(strikeThroughText(''), '');
  assert.equal(strikeThroughText(null), '');
  assert.equal(strikeThroughText(undefined), '');
});

test('planPriceAxisLabels combines all right-edge labels with colors, hit state, and collision gaps', () => {
  const priceToY = (price: number) => 600 - (price - 6980) * 10;
  const labels = planPriceAxisLabels({
    valueArea: { complete: false, vpoc: 7001.5, vah: 7009.5, val: 6991 },
    previousValueArea: { complete: false, vpoc: 7003, vah: 7009, val: 6996 },
    previousRthClose: 7009.75,
    sessionLevels: {
      eth: { complete: true, high: 7010, low: 6985, mid: 6997.5, poc: 7002 },
      rth: {
        complete: false,
        open: 7001,
        high: 7012,
        low: 6986,
        mid: 6999,
        close: 7011,
        vwap: 7006.5,
        ibh: 7008,
        ibl: 6988,
        ibRange: 20,
        ibHigh2x: 7028,
        ibLow2x: 6968,
      },
      fullVwap: { complete: true, value: 7004.25 },
    },
    priceToY,
    height: 600,
    precision: 2,
    touched: { ethHigh: true, ibLow: true, ethLow: false },
  });
  const byText = new Map(labels.map((label: any) => [label.text, label]));
  const expected = [
    'VPOC 7001.50*',
    'VAH 7009.50*',
    'VAL 6991.00*',
    'prev VPOC 7003.00*',
    'prev VAH 7009.00*',
    'prev VAL 6996.00*',
    'prev RTH CLOSE 7009.75',
    'ETH HIGH 7010.00',
    'ETH LOW 6985.00',
    'ETH MID 6997.50',
    'ONVPOC 7002.00',
    'FULL VWAP 7004.25',
    'RTH OPEN 7001.00*',
    'RTH HIGH 7012.00*',
    'RTH LOW 6986.00*',
    'RTH MID 6999.00*',
    'RTH VWAP 7006.50*',
    'IBH 7008.00*',
    'IBL 6988.00*',
    '2xIBH 7028.00*',
  ];
  assert.deepEqual([...byText.keys()].sort(), [...expected].sort());
  assert.equal(labels.length, expected.length);
  assert.equal(byText.has('2xIBL 6968.00*'), false, 'off-range 2xIBL label is omitted');
  assert.ok(![...byText.keys()].some((text) => text.includes('RTH CLOSE 7011')), 'current RTH close is omitted');

  // Stack is sorted top-to-bottom and clear of viewport edges with collision spacing.
  for (let i = 0; i < labels.length; i += 1) {
    assert.ok(labels[i].y >= AXIS_LABEL_MARGIN - 0.11, `${labels[i].text} above margin`);
    assert.ok(labels[i].y <= 600 - AXIS_LABEL_MARGIN + 0.11, `${labels[i].text} below margin`);
    if (i > 0) {
      assert.ok(labels[i].y > labels[i - 1].y);
      assert.ok(
        labels[i].y - labels[i - 1].y >= AXIS_LABEL_MIN_GAP - 0.11,
        `${labels[i - 1].text} -> ${labels[i].text} gap`,
      );
    }
  }

  // Group colors.
  assert.deepEqual(
    { back: byText.get('ETH LOW 6985.00').backColor, text: byText.get('ETH LOW 6985.00').textColor },
    AXIS_LABEL_COLORS.eth,
  );
  assert.deepEqual(
    { back: byText.get('RTH HIGH 7012.00*').backColor, text: byText.get('RTH HIGH 7012.00*').textColor },
    AXIS_LABEL_COLORS.rth,
  );
  assert.deepEqual(
    { back: byText.get('RTH VWAP 7006.50*').backColor, text: byText.get('RTH VWAP 7006.50*').textColor },
    AXIS_LABEL_COLORS.rthVwap,
  );
  assert.deepEqual(
    { back: byText.get('2xIBH 7028.00*').backColor, text: byText.get('2xIBH 7028.00*').textColor },
    AXIS_LABEL_COLORS.ib,
  );
  assert.deepEqual(
    { back: byText.get('FULL VWAP 7004.25').backColor, text: byText.get('FULL VWAP 7004.25').textColor },
    AXIS_LABEL_COLORS.fullVwap,
  );
  assert.deepEqual(
    { back: byText.get('prev VPOC 7003.00*').backColor, text: byText.get('prev VPOC 7003.00*').textColor },
    AXIS_LABEL_COLORS.previousVpoc,
  );
  assert.deepEqual(
    { back: byText.get('prev VAH 7009.00*').backColor, text: byText.get('prev VAH 7009.00*').textColor },
    AXIS_LABEL_COLORS.previousValueArea,
  );
  assert.deepEqual(
    { back: byText.get('VAH 7009.50*').backColor, text: byText.get('VAH 7009.50*').textColor },
    AXIS_LABEL_COLORS.valueArea,
  );
  assert.deepEqual(
    { back: byText.get('VPOC 7001.50*').backColor, text: byText.get('VPOC 7001.50*').textColor },
    AXIS_LABEL_COLORS.vpoc,
  );
  assert.equal(byText.get('VPOC 7001.50*').hit, false);
  assert.deepEqual(
    {
      back: byText.get('prev RTH CLOSE 7009.75').backColor,
      text: byText.get('prev RTH CLOSE 7009.75').textColor,
    },
    AXIS_LABEL_COLORS.previousValueArea,
  );
  assert.equal(byText.get('prev RTH CLOSE 7009.75').group, undefined);

  // Touched conditional-probability targets become muted gray tags.
  for (const text of ['ETH HIGH 7010.00', 'IBL 6988.00*']) {
    assert.equal(byText.get(text).hit, true);
    assert.equal(byText.get(text).backColor, AXIS_LABEL_COLORS.hit.back);
    assert.equal(byText.get(text).textColor, AXIS_LABEL_COLORS.hit.text);
  }
  assert.equal(byText.get('ETH LOW 6985.00').hit, false);
  assert.equal(byText.get('RTH HIGH 7012.00*').hit, false);

  assert.deepEqual(planPriceAxisLabels({ priceToY, height: 0 }), []);
  assert.deepEqual(planPriceAxisLabels({ priceToY: null, height: 600 }), []);
});

test('previous RTH close label omits current close and switches to hit styling when touched', () => {
  const priceToY = (price: number) => 500 - (price - 6980) * 10;
  const normal = planPriceAxisLabels({
    previousRthClose: 7000,
    priceToY,
    height: 500,
    precision: 2,
    touched: { prevRthClose: false },
  });
  assert.equal(normal.length, 1);
  assert.equal(normal[0].kind, 'prev-rth-close');
  assert.equal(normal[0].text, 'prev RTH CLOSE 7000.00');
  assert.equal(normal[0].hit, false);
  assert.equal(normal[0].backColor, AXIS_LABEL_COLORS.previousValueArea.back);

  const hit = planPriceAxisLabels({
    previousRthClose: 7000,
    priceToY,
    height: 500,
    precision: 2,
    touched: { prevRthClose: true },
  });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].hit, true);
  assert.equal(hit[0].backColor, AXIS_LABEL_COLORS.hit.back);
  assert.equal(hit[0].textColor, AXIS_LABEL_COLORS.hit.text);

  assert.deepEqual(
    planPriceAxisLabels({ previousRthClose: 6980, priceToY, height: 500, precision: 2 }),
    [],
    'off-range previous close is omitted',
  );
});

test('price-axis label primitive exposes axis views and re-plans on viewport changes', () => {
  let scale = 10;
  let paneHeight = 500;
  let updates = 0;
  const series = {
    priceToCoordinate(price: number) {
      return 500 - (price - 6980) * scale;
    },
  };
  const chart = { paneSize: () => ({ width: 1200, height: paneHeight }) };
  const primitive = createPriceAxisLabelPrimitive();
  primitive.attached({ chart, series, requestUpdate: () => { updates += 1; } });

  primitive.setData({
    valueArea: { complete: true, vah: 7000, val: 6990 },
    previousValueArea: null,
    sessionLevels: null,
    precision: 2,
    touched: null,
  });
  assert.equal(updates, 1);
  let views = primitive.priceAxisViews();
  assert.deepEqual(
    views.map((view: any) => ({ text: view.text(), y: view.coordinate() })),
    [
      { text: 'VAH 7000.00', y: 300 },
      { text: 'VAL 6990.00', y: 400 },
    ],
  );
  assert.equal(views[0].backColor(), AXIS_LABEL_COLORS.valueArea.back);
  assert.equal(views[0].textColor(), AXIS_LABEL_COLORS.valueArea.text);
  assert.equal(views[0].visible(), true);
  assert.equal(views[0].tickVisible(), true);

  // Simulate a price-scale zoom: updateAllViews refreshes coordinates without requestUpdate().
  scale = 20;
  primitive.updateAllViews();
  views = primitive.priceAxisViews();
  assert.deepEqual(
    views.map((view: any) => view.coordinate()),
    [100, 300],
  );
  assert.equal(updates, 1);

  // New state with a touched ETH level refreshes colors/text and requests a redraw.
  primitive.setData({
    valueArea: null,
    previousValueArea: null,
    sessionLevels: { eth: { complete: false, high: 7000 } },
    precision: 2,
    touched: { ethHigh: true },
  });
  assert.equal(updates, 2);
  views = primitive.priceAxisViews();
  assert.equal(views.length, 1);
  assert.equal(views[0].text(), strikeThroughText('ETH HIGH 7000.00*'));
  assert.equal(views[0].text().replace(/\u0336/g, ''), 'ETH HIGH 7000.00*');
  assert.equal(views[0].coordinate(), 100);
  assert.equal(views[0].backColor(), AXIS_LABEL_COLORS.hit.back);
  assert.equal(views[0].textColor(), AXIS_LABEL_COLORS.hit.text);

  // Hidden/zero-height panes produce no views, then repopulate when visible again.
  paneHeight = 0;
  primitive.updateAllViews();
  assert.deepEqual(primitive.priceAxisViews(), []);
  paneHeight = 500;
  primitive.updateAllViews();
  assert.equal(primitive.priceAxisViews().length, 1);

  primitive.setData(null);
  assert.equal(updates, 3);
  assert.deepEqual(primitive.priceAxisViews(), []);

  primitive.detached();
  primitive.setData({
    valueArea: { complete: true, vah: 7000, val: 6990 },
    precision: 2,
  });
  assert.equal(updates, 3, 'detached primitive does not request chart updates');
  assert.deepEqual(primitive.priceAxisViews(), []);
});
