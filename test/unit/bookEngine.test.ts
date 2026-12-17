import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOK_PRESENCE,
  BOOK_UPDATE,
  BookEngine,
  type BookMessage,
} from '../../src/domain/bookEngine.js';

const BOTH = BOOK_PRESENCE.BID | BOOK_PRESENCE.ASK;

function lvl(price: number, size: number, orders = 1, implicitSize = 0) {
  return { price, size, orders, implicitSize };
}

function image(overrides: Partial<BookMessage> = {}): BookMessage {
  return {
    updateType: BOOK_UPDATE.SNAPSHOT_IMAGE,
    presenceBits: BOTH,
    bids: [lvl(7070, 10), lvl(7069.75, 20)],
    asks: [lvl(7070.25, 8), lvl(7070.5, 15)],
    timeMs: 1000,
    ...overrides,
  };
}

function delta(updateType: number, overrides: Partial<BookMessage> = {}): BookMessage {
  return {
    updateType,
    presenceBits: BOTH,
    bids: [],
    asks: [],
    timeMs: 2000,
    ...overrides,
  };
}

test('SNAPSHOT_IMAGE replaces the book and sorts best-first', () => {
  const engine = new BookEngine('ESH7', 'CME', 0.25);
  assert.equal(engine.getState(), 'unavailable');
  const result = engine.apply(image({ bids: [lvl(7069.75, 20), lvl(7070, 10)], asks: [lvl(7070.5, 15), lvl(7070.25, 8)] }));
  assert.equal(result.changed, true);
  assert.deepEqual(result.anomalies, []);
  assert.equal(result.snapshot.state, 'synced');
  assert.deepEqual(result.snapshot.bids.map((level) => level.price), [7070, 7069.75]);
  assert.deepEqual(result.snapshot.asks.map((level) => level.price), [7070.25, 7070.5]);
  assert.equal(result.snapshot.bids[0].size, 10);
});

test('SOLO upserts and zero-size levels delete, and only touched side changes', () => {
  const engine = new BookEngine('ESH7', 'CME', 0.25);
  engine.apply(image());
  const result = engine.apply(
    delta(BOOK_UPDATE.SOLO, {
      presenceBits: BOOK_PRESENCE.BID,
      bids: [lvl(7070, 25), lvl(7069.75, 0), lvl(7069.5, 5)],
      asks: [lvl(9999, 1)],
    }),
  );
  assert.equal(result.changed, true);
  assert.deepEqual(result.anomalies, []);
  assert.equal(result.snapshot.state, 'synced');
  assert.deepEqual(result.snapshot.bids.map((level) => [level.price, level.size]), [
    [7070, 25],
    [7069.5, 5],
  ]);
  assert.deepEqual(result.snapshot.asks.map((level) => level.price), [7070.25, 7070.5]);
});

test('BEGIN/MIDDLE do not publish changes; END commits the batch atomically', () => {
  const engine = new BookEngine('ESH7', 'CME', 0.25);
  engine.apply(image());

  const begin = engine.apply(delta(BOOK_UPDATE.BEGIN, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7070, 30)] }));
  assert.equal(begin.changed, false);
  assert.equal(begin.snapshot.bids[0].size, 10, 'BEGIN must not mutate visible book');

  const middle = engine.apply(
    delta(BOOK_UPDATE.MIDDLE, { presenceBits: BOOK_PRESENCE.ASK, asks: [lvl(7070.25, 0), lvl(7070.75, 4)] }),
  );
  assert.equal(middle.changed, false);
  assert.equal(middle.snapshot.asks[0].size, 8);
  assert.equal(middle.snapshot.asks.length, 2);

  const end = engine.apply(delta(BOOK_UPDATE.END, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7069.75, 0)] }));
  assert.equal(end.changed, true);
  assert.deepEqual(end.anomalies, []);
  assert.equal(end.snapshot.state, 'synced');
  assert.deepEqual(end.snapshot.bids.map((level) => [level.price, level.size]), [[7070, 30]]);
  assert.deepEqual(end.snapshot.asks.map((level) => [level.price, level.size]), [[7070.5, 15], [7070.75, 4]]);
  assert.equal(end.snapshot.timeMs, 2000);
});

test('END without BEGIN marks the book stale and discards the update', () => {
  const engine = new BookEngine('ESH7', 'CME', 0.25);
  engine.apply(image());
  const result = engine.apply(delta(BOOK_UPDATE.END, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7070, 99)] }));
  assert.equal(result.changed, true);
  assert.equal(result.snapshot.state, 'stale');
  assert.ok(result.anomalies.length > 0);
  assert.equal(result.snapshot.bids[0].size, 10);
});

test('BEGIN while a batch is open marks stale and discards both batches', () => {
  const engine = new BookEngine('ESH7', 'CME', 0.25);
  engine.apply(image());
  engine.apply(delta(BOOK_UPDATE.BEGIN, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7070, 50)] }));
  const result = engine.apply(delta(BOOK_UPDATE.BEGIN, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7070, 60)] }));
  assert.equal(result.snapshot.state, 'stale');
  assert.ok(result.anomalies.length > 0);
  const end = engine.apply(delta(BOOK_UPDATE.END));
  assert.equal(end.snapshot.state, 'stale');
  assert.ok(end.anomalies.length > 0);
});

test('delta updates are rejected until a snapshot image exists; CLEAR and NO_BOOK reset state', () => {
  const engine = new BookEngine('ESH7', 'CME', 0.25);
  const early = engine.apply(delta(BOOK_UPDATE.SOLO, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7070, 1)] }));
  assert.equal(early.snapshot.state, 'unavailable');
  assert.ok(early.anomalies.length > 0);
  assert.equal(early.snapshot.bids.length, 0);

  engine.apply(image());
  const cleared = engine.apply(delta(BOOK_UPDATE.CLEAR_ORDER_BOOK));
  assert.equal(cleared.snapshot.state, 'stale');
  assert.equal(cleared.snapshot.bids.length, 0);
  assert.equal(cleared.snapshot.asks.length, 0);

  const afterClear = engine.apply(delta(BOOK_UPDATE.SOLO, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7070, 2)] }));
  assert.equal(afterClear.snapshot.state, 'stale');
  assert.ok(afterClear.anomalies.length > 0);

  engine.apply(image());
  const noBook = engine.apply(delta(BOOK_UPDATE.NO_BOOK));
  assert.equal(noBook.snapshot.state, 'unavailable');
  assert.equal(noBook.snapshot.bids.length, 0);
});

test('transient cross from independent SOLO bid/ask deltas converges without latching stale', () => {
  const engine = new BookEngine('ESH7', 'CME', 0.25);
  engine.apply(image());

  // Live Rithmic ordering: the bid trades up to the old ask price first...
  const bid = engine.apply(
    delta(BOOK_UPDATE.SOLO, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7070.25, 5)] }),
  );
  assert.equal(bid.snapshot.state, 'synced');
  assert.deepEqual(bid.anomalies, []);
  assert.equal(bid.snapshot.bids[0].price, 7070.25);
  assert.equal(bid.snapshot.asks[0].price, 7070.25, 'opposite-side delete has not arrived yet');

  // ...then a few messages later the old ask level is deleted and the book is uncrossed.
  const askDelete = engine.apply(
    delta(BOOK_UPDATE.SOLO, { presenceBits: BOOK_PRESENCE.ASK, asks: [lvl(7070.25, 0)] }),
  );
  assert.equal(askDelete.snapshot.state, 'synced');
  assert.deepEqual(askDelete.anomalies, []);
  assert.equal(askDelete.snapshot.bids[0].price, 7070.25);
  assert.equal(askDelete.snapshot.asks[0].price, 7070.5);

  // A following bid update still applies normally.
  const next = engine.apply(
    delta(BOOK_UPDATE.SOLO, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7070.25, 9)] }),
  );
  assert.equal(next.snapshot.state, 'synced');
  assert.equal(next.snapshot.bids[0].size, 9);
});

test('off-tick price and unknown update types fail safe', () => {
  const engine = new BookEngine('ESH7', 'CME', 0.25);
  engine.apply(image());
  const offTick = engine.apply(delta(BOOK_UPDATE.SOLO, { presenceBits: BOOK_PRESENCE.BID, bids: [lvl(7070.1, 1)] }));
  assert.equal(offTick.snapshot.state, 'stale');
  assert.ok(offTick.anomalies.some((a) => a.includes('Off-tick')));

  engine.apply(image());
  const unknown = engine.apply(delta(99));
  assert.equal(unknown.snapshot.state, 'stale');
  assert.ok(unknown.anomalies.some((a) => a.includes('Unknown')));
});

test('float noise on valid tick prices is normalized', () => {
  const engine = new BookEngine('GCQ6', 'COMEX', 0.1);
  const result = engine.apply(
    image({ bids: [lvl(4151.900000000001, 3)], asks: [lvl(4152.0000000000005, 4)] }),
  );
  assert.equal(result.snapshot.state, 'synced');
  assert.equal(result.snapshot.bids[0].price, 4151.9);
  assert.equal(result.snapshot.asks[0].price, 4152);
});
