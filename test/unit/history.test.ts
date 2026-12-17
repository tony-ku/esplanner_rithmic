import test from 'node:test';
import assert from 'node:assert/strict';
import { replayHistory, type HistoryPageRequest } from '../../src/providers/rprotocol/history.js';
import type { ProtoObject } from '../../src/providers/rprotocol/proto.js';

function barFrame(marker: number, close = 7000): ProtoObject {
  return {
    template_id: 203,
    user_msg: ['hist'],
    rq_handler_rp_code: ['0'],
    rp_code: [],
    marker,
    num_trades: 1,
    volume: 10,
    bid_volume: 4,
    ask_volume: 6,
    open_price: close,
    high_price: close + 1,
    low_price: close - 1,
    close_price: close,
  };
}

function terminalFrame(rpCode = '0'): ProtoObject {
  return {
    template_id: 203,
    user_msg: ['hist'],
    rq_handler_rp_code: [],
    rp_code: [rpCode],
  };
}

const BASE_INPUT = { symbol: 'ESH7', exchange: 'CME', periodSec: 60, fromSec: 60, toSec: 300 };

test('single page returns bars sorted with close marker converted to open time', async () => {
  const requests: HistoryPageRequest[] = [];
  const result = await replayHistory(BASE_INPUT, {
    pageLimit: 10,
    requestPage: async (request) => {
      requests.push(request);
      return [barFrame(180), terminalFrame(), barFrame(120)];
    },
  });
  assert.equal(result.complete, true);
  assert.equal(result.pages, 1);
  assert.deepEqual(result.bars.map((b) => b.time), [60, 120]);
  assert.equal(result.bars[0].source, 'rithmic-history');
  assert.equal(result.bars[0].status, 'official');
  assert.equal(requests[0].startIndex, 60);
  assert.equal(requests[0].finishIndex, 300);
  assert.equal(requests[0].resumeBars, true);
});

test('full pages paginate transparently, dedupe overlapping markers, and finish at the window end', async () => {
  const requests: HistoryPageRequest[] = [];
  const result = await replayHistory(BASE_INPUT, {
    pageLimit: 2,
    requestPage: async (request) => {
      requests.push(request);
      if (request.startIndex === 60) {
        return [barFrame(120), barFrame(180), terminalFrame()];
      }
      // Server inclusively repeats the boundary bar marker 180.
      return [barFrame(180), barFrame(240), barFrame(300), terminalFrame()];
    },
  });
  assert.equal(result.complete, true);
  assert.equal(result.pages, 2);
  assert.deepEqual(result.bars.map((b) => b.time), [60, 120, 180, 240]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].startIndex, 180);
  assert.equal(result.bars.filter((b) => b.time === 120).length, 1, 'duplicate boundary bar deduped');
});

test('a full page followed by no new bars stops as incomplete instead of looping', async () => {
  let calls = 0;
  const result = await replayHistory(BASE_INPUT, {
    pageLimit: 2,
    requestPage: async () => {
      calls += 1;
      // Both pages only return the same two markers; second request starts at 180.
      return [barFrame(120), barFrame(180), terminalFrame()];
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.complete, false);
  assert.equal(result.pages, 2);
  assert.deepEqual(result.bars.map((b) => b.time), [60, 120]);
});

test('page cap marks replay incomplete and an empty page is treated as complete', async () => {
  const capped = await replayHistory({ ...BASE_INPUT, toSec: 60 + 20 * 60 }, {
    pageLimit: 2,
    maxPages: 3,
    requestPage: async (request) => {
      const startMarker = request.startIndex + 60;
      return [barFrame(startMarker), barFrame(startMarker + 60), terminalFrame()];
    },
  });
  assert.equal(capped.pages, 3);
  assert.equal(capped.complete, false);

  let calls = 0;
  const empty = await replayHistory(BASE_INPUT, {
    pageLimit: 10,
    requestPage: async () => {
      calls += 1;
      return [terminalFrame()];
    },
  });
  assert.equal(calls, 1);
  assert.equal(empty.complete, true);
  assert.deepEqual(empty.bars, []);
});

test('invalid ranges return empty complete result without requests', async () => {
  let calls = 0;
  const result = await replayHistory(
    { ...BASE_INPUT, fromSec: 300, toSec: 300 },
    { requestPage: async () => { calls += 1; return []; } },
  );
  assert.deepEqual(result, { bars: [], complete: true, pages: 0 });
  assert.equal(calls, 0);
});
