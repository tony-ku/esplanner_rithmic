import test from 'node:test';
import assert from 'node:assert/strict';
import { MboBookEngine } from '../../src/domain/mboBook.js';
import {
  decodeDepthByOrder,
  decodeDepthByOrderSnapshot,
  isDepthByOrderTerminalFrame,
} from '../../src/providers/rprotocol/decoder.js';
import {
  buildDepthByOrderSnapshotPayload,
  buildDepthByOrderUpdatesPayload,
} from '../../src/providers/rprotocol/messages.js';

test('depth-by-order request builders use templates 115/117 and optional depth_price', () => {
  const snapshot = buildDepthByOrderSnapshotPayload({ symbol: 'ESH7', exchange: 'CME' });
  assert.equal(snapshot.template_id, 115);
  assert.equal(snapshot.symbol, 'ESH7');
  assert.equal(snapshot.exchange, 'CME');
  assert.equal('depth_price' in snapshot, false);
  const snapshotAtPrice = buildDepthByOrderSnapshotPayload({ symbol: 'ESH7', exchange: 'CME', depthPrice: 7000 });
  assert.equal(snapshotAtPrice.depth_price, 7000);

  const sub = buildDepthByOrderUpdatesPayload({ symbol: 'ESH7', exchange: 'CME', request: 1 });
  assert.equal(sub.template_id, 117);
  assert.equal(sub.request, 1);
  const unsub = buildDepthByOrderUpdatesPayload({ symbol: 'ESH7', exchange: 'CME', request: 2, depthPrice: 7000.25 });
  assert.equal(unsub.request, 2);
  assert.equal(unsub.depth_price, 7000.25);
});

test('decodeDepthByOrderSnapshot parses orders, priorities, side and terminal frames', () => {
  const frame = decodeDepthByOrderSnapshot({
    symbol: 'ESH7',
    exchange: 'CME',
    rq_handler_rp_code: ['0'],
    sequence_number: '42',
    depth_side: 1,
    depth_price: 7000,
    depth_size_64: ['4', '7'],
    depth_order_priority: ['100', '200'],
    exchange_order_id: ['ord-a', 'ord-b'],
  });
  assert.equal(frame.isTerminal, false);
  assert.equal(frame.side, 'buy');
  assert.equal(frame.price, 7000);
  assert.equal(frame.sequence, '42');
  assert.deepEqual(frame.orders, [
    { orderId: 'ord-a', size: 4, priority: '100' },
    { orderId: 'ord-b', size: 7, priority: '200' },
  ]);
  const sellFrame = decodeDepthByOrderSnapshot({
    symbol: 'ESH7',
    exchange: 'CME',
    rq_handler_rp_code: ['0'],
    depth_side: 2,
    depth_price: 7000.25,
    depth_size: [3],
    exchange_order_id: ['ord-c'],
  });
  assert.equal(sellFrame.side, 'sell');
  assert.equal(sellFrame.orders[0].priority, '0');
  assert.throws(
    () =>
      decodeDepthByOrderSnapshot({
        depth_side: 1,
        depth_price: 7000,
        depth_size_64: [1, 2],
        exchange_order_id: ['only-one'],
      }),
    /does not match/,
  );
  const terminalRaw = { symbol: 'ESH7', exchange: 'CME', rq_handler_rp_code: [], rp_code: ['0'] };
  assert.equal(isDepthByOrderTerminalFrame(terminalRaw), true);
  const terminal = decodeDepthByOrderSnapshot(terminalRaw);
  assert.equal(terminal.isTerminal, true);
});

test('decodeDepthByOrder decodes batched NEW/CHANGE/DELETE events safely', () => {
  const batch = decodeDepthByOrder({
    symbol: 'ESH7',
    exchange: 'CME',
    sequence_number: '43',
    update_type: [1, 2, 3],
    transaction_type: [1, 1, 2],
    depth_price: [7000, 6999.75, 7000.5],
    prev_depth_price: [0, 7000, 7000.5],
    prev_depth_price_flag: [false, true, false],
    depth_size_64: ['5', '9', '0'],
    depth_order_priority: ['10', '11', '12'],
    exchange_order_id: ['o1', 'o2', 'o3'],
    ssboe: 1_790_000_000,
    usecs: 250_000,
  });
  assert.equal(batch.sequence, '43');
  assert.equal(batch.timeMs, 1_790_000_000_250);
  assert.deepEqual(batch.updates, [
    { updateType: 'new', side: 'buy', price: 7000, size: 5, priority: '10', orderId: 'o1' },
    {
      updateType: 'change',
      side: 'buy',
      price: 6999.75,
      prevPrice: 7000,
      size: 9,
      priority: '11',
      orderId: 'o2',
    },
    { updateType: 'delete', side: 'sell', price: 7000.5, size: 0, priority: '12', orderId: 'o3' },
  ]);
  assert.throws(
    () =>
      decodeDepthByOrder({
        update_type: [1, 2],
        transaction_type: [1, 1],
        depth_price: [7000, 7001],
        depth_size_64: [1],
        exchange_order_id: ['a', 'b'],
      }),
    /does not match/,
  );
  assert.throws(
    () =>
      decodeDepthByOrder({
        update_type: [9],
        transaction_type: [1],
        depth_price: [7000],
        depth_size_64: [1],
        exchange_order_id: ['a'],
      }),
    /Invalid depth-by-order update_type/,
  );
});

test('MboBookEngine builds snapshot, applies buffered/live updates and trims around BBO', () => {
  const engine = new MboBookEngine();
  engine.setMarket('ESH7', 'CME');
  engine.loadSnapshot(
    [
      {
        sequence: '100',
        side: 'buy',
        price: 7000,
        orders: [
          { orderId: 'b2', size: 5, priority: '20' },
          { orderId: 'b1', size: 10, priority: '10' },
        ],
      },
      { sequence: '100', side: 'sell', price: 7000.25, orders: [{ orderId: 'a1', size: 4, priority: '5' }] },
      { sequence: '100', side: 'sell', price: 7000.5, orders: [{ orderId: 'a2', size: 8, priority: '6' }] },
    ],
    '100',
    [
      // Buffered live update while snapshot streams: add new bid at 7000.25? no, bid 6999.75.
      {
        updateType: 'new',
        side: 'buy',
        price: 6999.75,
        size: 3,
        priority: '30',
        orderId: 'b3',
      },
      // Change price/size of an existing order.
      {
        updateType: 'change',
        side: 'buy',
        price: 6999.75,
        prevPrice: 7000,
        size: 7,
        priority: '21',
        orderId: 'b2',
      },
      // Delete ask order.
      { updateType: 'delete', side: 'sell', price: 7000.5, size: 8, priority: '6', orderId: 'a2' },
    ],
    1000,
  );
  assert.equal(engine.getOrdersCount(), 4);
  assert.equal(engine.getAnomalyCount(), 0);
  let snap = engine.getSnapshot({ levels: 10 });
  assert.equal(snap.state, 'synced');
  assert.equal(snap.bids.length, 2);
  assert.equal(snap.bids[0].price, 7000);
  assert.equal(snap.bids[0].size, 10);
  assert.equal(snap.bids[0].orderCount, 1);
  assert.deepEqual(
    snap.bids[0].orders.map((order) => order.orderId),
    ['b1'],
  );
  assert.equal(snap.bids[1].price, 6999.75);
  assert.equal(snap.bids[1].size, 10);
  assert.equal(snap.bids[1].orderCount, 2);
  // FIFO priority ascending within the level.
  assert.deepEqual(
    snap.bids[1].orders.map((order) => order.orderId),
    ['b2', 'b3'],
  );
  assert.equal(snap.bids[1].orders.find((order) => order.orderId === 'b2')?.size, 7);
  assert.deepEqual(
    snap.asks.map((level) => level.price),
    [7000.25],
  );

  // Live NEW/DELETE and stale/malformed handling.
  const changed = engine.applyUpdates(
    [
      { updateType: 'new', side: 'sell', price: 7001, size: 2, priority: '99', orderId: 'a3' },
      { updateType: 'delete', side: 'sell', price: 7001, size: 0, priority: '99', orderId: 'missing' },
      { updateType: 'new', side: 'buy', price: 7000, size: 0, priority: '1', orderId: 'zero' },
    ],
    '101',
    2000,
  );
  assert.equal(changed, 1);
  assert.equal(engine.getAnomalyCount(), 2);
  assert.equal(engine.getSequence(), '101');
  snap = engine.getSnapshot({ levels: 10 });
  assert.deepEqual(
    snap.asks.map((level) => level.price),
    [7000.25, 7001],
  );

  // Depth-window trimming around BBO: keep 7001 -> 7000 (2 ticks at 0.25).
  snap = engine.getSnapshot({ levels: 10, depthTicks: 4, tickSize: 0.25 }, 'synced');
  assert.deepEqual(
    snap.bids.map((level) => level.price),
    [7000, 6999.75],
  );
  assert.deepEqual(
    snap.asks.map((level) => level.price),
    [7000.25, 7001],
  );
  const trimmed = engine.getSnapshot({ levels: 1 });
  assert.equal(trimmed.bids.length, 1);
  assert.equal(trimmed.asks.length, 1);
});

test('MboBookEngine tracks per-level consumption, pulls, refills and 1-second activity buckets', () => {
  const engine = new MboBookEngine();
  engine.setMarket('ESH7', 'CME');
  const baseMs = 1_790_000_000_000;
  engine.loadSnapshot(
    [
      { side: 'buy', price: 7000, orders: [{ orderId: 'b1', size: 10, priority: '1' }] },
      { side: 'sell', price: 7000.25, orders: [{ orderId: 'a1', size: 10, priority: '2' }] },
    ],
    '1',
    [],
    baseMs,
  );
  // Aggressive sell trades 4 at the bid; deleting the 10-lot consumes 4 and pulls 6.
  engine.recordTrade({ timeMs: baseMs + 100, price: 7000, size: 4, aggressor: 'sell' });
  engine.applyUpdates(
    [{ updateType: 'delete', side: 'buy', price: 7000, size: 0, priority: '1', orderId: 'b1' }],
    '2',
    baseMs + 200,
  );
  let snap = engine.getSnapshot({ levels: 10, nowMs: baseMs + 500 }, 'synced');
  assert.equal(snap.bids.length, 0);
  // The old bid level no longer has resting orders; activity is visible on a
  // re-added order at the same price below.

  // A new order at the same bid price within the refill window counts as a refill.
  engine.applyUpdates(
    [{ updateType: 'new', side: 'buy', price: 7000, size: 8, priority: '3', orderId: 'b2' }],
    '3',
    baseMs + 1_200,
  );
  snap = engine.getSnapshot({ levels: 10, nowMs: baseMs + 1_500 }, 'synced');
  assert.equal(snap.bids.length, 1);
  const activity = snap.bids[0].activity;
  assert.ok(activity);
  assert.equal(activity.consumedSize, 4);
  assert.equal(activity.pulledSize, 6);
  assert.equal(activity.pullRatio, 0.6);
  assert.equal(activity.addedSize, 8);
  assert.equal(activity.addedOrders, 1);
  assert.equal(activity.removedOrders, 1);
  assert.equal(activity.refillCount, 1);
  assert.equal(activity.sellVolume, 4);
  assert.equal(activity.buyVolume, 0);
  assert.equal(activity.lastEventType, 'refill');
  assert.equal(activity.largestOrderSize, 8);

  // Activity expires from the rolling level window after 5 seconds.
  const stale = engine.getSnapshot({ levels: 10, nowMs: baseMs + 7_000 }, 'synced');
  assert.equal(stale.bids[0].activity, undefined);

  // Apply a size-reducing CHANGE with an aggressive buy trade: 3 consumed, 1 pulled.
  engine.recordTrade({ timeMs: baseMs + 2_000, price: 7000.25, size: 3, aggressor: 'buy' });
  engine.applyUpdates(
    [{ updateType: 'change', side: 'sell', price: 7000.25, size: 6, priority: '2', orderId: 'a1' }],
    '4',
    baseMs + 2_100,
  );
  // Still within the original level activity window for the ask level (created at 2_100).
  snap = engine.getSnapshot({ levels: 10, nowMs: baseMs + 2_200 }, 'synced');
  const askActivity = snap.asks[0].activity;
  assert.ok(askActivity);
  assert.equal(askActivity.consumedSize, 3);
  assert.equal(askActivity.pulledSize, 1);
  assert.equal(askActivity.lastEventType, 'consume');
  assert.equal(askActivity.buyVolume, 3);

  // A later size increase within the refill window counts as a refill.
  engine.applyUpdates(
    [{ updateType: 'change', side: 'sell', price: 7000.25, size: 9, priority: '2', orderId: 'a1' }],
    '5',
    baseMs + 2_500,
  );
  snap = engine.getSnapshot({ levels: 10, nowMs: baseMs + 2_600 }, 'synced');
  assert.equal(snap.asks[0].activity?.addedSize, 3);
  assert.equal(snap.asks[0].activity?.refillCount, 1);
  assert.equal(snap.asks[0].activity?.lastEventType, 'refill');

  // Buckets are aligned to 1-second epoch boundaries.
  const buckets = engine.getActivityBuckets();
  assert.deepEqual(
    buckets.map((bucket) => bucket.time),
    [
      Math.floor(baseMs / 1000),
      Math.floor((baseMs + 1_200) / 1000),
      Math.floor((baseMs + 2_000) / 1000),
    ],
  );
  const firstBucket = buckets.find((bucket) => bucket.time === Math.floor(baseMs / 1000));
  assert.ok(firstBucket);
  const firstBid = firstBucket.levels.find((cell) => cell.price === 7000);
  assert.ok(firstBid);
  assert.equal(firstBid.bidRemovedSize, 10);
  assert.equal(firstBid.bidConsumedSize, 4);
  assert.equal(firstBid.bidPulledSize, 6);
  assert.equal(firstBid.sellVolume, 4);

  const secondBucket = buckets.find((bucket) => bucket.time === Math.floor((baseMs + 2_000) / 1000));
  const askCell = secondBucket?.levels.find((cell) => cell.price === 7000.25);
  assert.ok(askCell);
  assert.equal(askCell.askConsumedSize, 3);
  assert.equal(askCell.askPulledSize, 1);
  assert.equal(askCell.buyVolume, 3);

  const dirty = engine.takeDirtyActivityBuckets();
  assert.ok(dirty.length > 0);
  assert.equal(engine.takeDirtyActivityBuckets().length, 0);

  // Filtering by second range works, and market switches clear analytics.
  const filtered = engine.getActivityBuckets(Math.floor(baseMs / 1000), Math.floor(baseMs / 1000));
  assert.equal(filtered.length, 1);
  engine.setMarket('NQH7', 'CME');
  assert.equal(engine.getActivityBuckets().length, 0);
});

test('MboBookEngine caps FIFO order previews while preserving totals and largest orders', () => {
  const engine = new MboBookEngine();
  engine.setMarket('ESH7', 'CME');
  engine.loadSnapshot(
    [
      {
        side: 'buy',
        price: 7000,
        orders: [1, 2, 3, 4, 5, 6].map((size, index) => ({
          orderId: `o${index + 1}`,
          size,
          priority: String(index + 1),
        })),
      },
    ],
    '1',
    [],
    1_000,
  );
  const capped = engine.getSnapshot({ levels: 1, orders: 2, nowMs: 1_000 });
  const level = capped.bids[0];
  assert.equal(level.orderCount, 6);
  assert.equal(level.size, 21);
  assert.equal(level.orders.length, 2);
  assert.deepEqual(
    level.orders.map((order) => order.orderId),
    ['o1', 'o2'],
  );
  assert.equal(level.ordersTruncated, true);
  assert.deepEqual(
    level.largestOrders?.map((order) => order.size),
    [6, 5, 4, 3],
  );
  const uncapped = engine.getSnapshot({ levels: 1, orders: 10, nowMs: 1_000 });
  assert.equal(uncapped.bids[0].orders.length, 6);
  assert.equal(uncapped.bids[0].ordersTruncated, undefined);
  // Default cap is 12; the largestOrders metadata stays available regardless.
  assert.equal(uncapped.bids[0].largestOrders?.length, 4);
});

test('MboBookEngine reclassifies pulled removals when the fill trade arrives after the order event', () => {
  const engine = new MboBookEngine();
  engine.setMarket('ESH7', 'CME');
  const baseMs = 1_790_000_100_000;
  engine.loadSnapshot(
    [{ side: 'buy', price: 7000, orders: [{ orderId: 'b1', size: 10, priority: '1' }] }],
    '1',
    [],
    baseMs,
  );
  // Delete arrives before the fill print: initially all 10 look pulled.
  engine.applyUpdates(
    [{ updateType: 'delete', side: 'buy', price: 7000, size: 0, priority: '1', orderId: 'b1' }],
    '2',
    baseMs + 100,
  );
  let snap = engine.getSnapshot({ levels: 10, nowMs: baseMs + 150 }, 'synced');
  assert.equal(snap.bids.length, 0);
  const bucketSec = Math.floor(baseMs / 1000);
  let cell = engine
    .getActivityBuckets(bucketSec, bucketSec)[0]
    ?.levels.find((entry) => entry.price === 7000);
  // The level has no resting order now, so inspect the bucket directly.
  assert.ok(cell);
  assert.equal(cell.bidRemovedSize, 10);
  assert.equal(cell.bidPulledSize, 10);
  assert.equal(cell.bidConsumedSize, 0);
  engine.takeDirtyActivityBuckets();

  // Fill print 4 arrives 150ms later; 4 moves from pulled to consumed.
  engine.recordTrade({ timeMs: baseMs + 250, price: 7000, size: 4, aggressor: 'sell' });
  cell = engine
    .getActivityBuckets(bucketSec, bucketSec)[0]
    ?.levels.find((entry) => entry.price === 7000);
  assert.ok(cell);
  assert.equal(cell.bidPulledSize, 6);
  assert.equal(cell.bidConsumedSize, 4);
  assert.equal(cell.sellVolume, 4);
  assert.ok(engine.takeDirtyActivityBuckets().some((bucket) => bucket.time === bucketSec));

  // A second sell print of 7 matches the remaining 6 pending removal; the
  // extra 1 remains unconsumed trade capacity.
  engine.recordTrade({ timeMs: baseMs + 400, price: 7000, size: 7, aggressor: 'sell' });
  cell = engine
    .getActivityBuckets(bucketSec, bucketSec)[0]
    ?.levels.find((entry) => entry.price === 7000);
  assert.ok(cell);
  assert.equal(cell.bidPulledSize, 0);
  assert.equal(cell.bidConsumedSize, 10);
  assert.equal(cell.sellVolume, 11);

  // Re-add an order at the level and show accumulated consumed volume is
  // presented in the level's rolling activity while it is still fresh.
  engine.applyUpdates(
    [{ updateType: 'new', side: 'buy', price: 7000, size: 2, priority: '2', orderId: 'b2' }],
    '3',
    baseMs + 450,
  );
  snap = engine.getSnapshot({ levels: 10, nowMs: baseMs + 500 }, 'synced');
  assert.equal(snap.bids.length, 1);
  assert.equal(snap.bids[0].activity?.consumedSize, 10);
  assert.equal(snap.bids[0].activity?.pulledSize, 0);
  assert.equal(snap.bids[0].activity?.sellVolume, 11);
});
