import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTpoProfiles,
  buildTpoSessionProfile,
  computeTpoValueArea,
  computeTpoViewport,
  computeVolumeProfileRows,
  letterForBracket,
  TPO_LETTER_MIN_ROW_HEIGHT,
  TPO_MIN_ROW_HEIGHT,
} from '../../public/tpo-core.js';
import {
  normalizeSettings,
  loadSettings,
  saveSettings,
  SETTINGS_STORAGE_KEY,
  SETTINGS_VERSION,
  DEFAULT_SETTINGS,
} from '../../public/settings-core.js';

const instrument = { tickSize: 0.25, pricePrecision: 2 };

function makeRows(prices, counts) {
  return prices.map((price, i) => ({
    rowIndex: i,
    price,
    priceLow: price,
    priceHigh: price,
    tpoCount: counts[i],
  }));
}

function minute(timeSec, priceVolumes, ohlc = {}) {
  const levels = priceVolumes.map(([price, bid, ask, neutral = 0]) => ({
    price,
    bidVolume: bid,
    askVolume: ask,
    neutralVolume: neutral,
    trades: 1,
  }));
  const prices = priceVolumes.map(([price]) => price);
  const high = ohlc.high ?? Math.max(...prices);
  const low = ohlc.low ?? Math.min(...prices);
  return {
    time: timeSec,
    open: ohlc.open ?? prices[0],
    high,
    low,
    close: ohlc.close ?? prices[prices.length - 1],
    volume: levels.reduce((sum, level) => sum + level.bidVolume + level.askVolume + level.neutralVolume, 0),
    trades: levels.length,
    levels,
    complete: true,
    source: 'rithmic-profile',
  };
}

test('letter sequence is A..Z, a..z, then AA, AB...', () => {
  assert.equal(letterForBracket(0), 'A');
  assert.equal(letterForBracket(25), 'Z');
  assert.equal(letterForBracket(26), 'a');
  assert.equal(letterForBracket(51), 'z');
  assert.equal(letterForBracket(52), 'AA');
  assert.equal(letterForBracket(53), 'AB');
  assert.equal(letterForBracket(77), 'AZ');
  assert.equal(letterForBracket(103), 'Az');
});

test('TPO value area Method A vs Method B produces their documented expansions', () => {
  const rows = makeRows([100, 101, 102, 103, 104, 105, 106], [1, 2, 3, 5, 4, 2, 1]);
  const a = computeTpoValueArea(rows, 70, 'A');
  assert.equal(a.pocRowIndex, 3);
  assert.equal(a.pocPrice, 103);
  assert.equal(a.totalTpo, 18);
  assert.equal(a.valRowIndex, 1);
  assert.equal(a.vahRowIndex, 5);
  assert.equal(a.val, 101);
  assert.equal(a.vah, 105);
  const b = computeTpoValueArea(rows, 70, 'B');
  // Method B adds the pair above (6) first, then switches to single rows when
  // the next pair would exceed the target and adds the larger single below.
  assert.equal(b.pocRowIndex, 3);
  assert.equal(b.valRowIndex, 2);
  assert.equal(b.vahRowIndex, 5);
});

test('TPO POC ties choose the row closest to profile center, then lower price', () => {
  const rows = makeRows([100, 101, 102, 103, 104], [1, 2, 2, 2, 1]);
  const va = computeTpoValueArea(rows, 50, 'A');
  assert.equal(va.pocRowIndex, 2); // 102 is at the center of 100..104
  assert.equal(va.pocPrice, 102);
  const lowTie = computeTpoValueArea(makeRows([100, 101, 102, 103], [1, 3, 3, 1]), 50, 'A');
  // Center of 100..103 is 101.5; both 101 and 102 are 0.5 away -> lower 101.
  assert.equal(lowTie.pocRowIndex, 1);
});

test('TPO profile letter granularity 1, 2 and 4 ticks groups rows and counts a bracket once per row', () => {
  const sessionStartMs = 1_700_000_000_000;
  const startSec = sessionStartMs / 1000;
  // Bracket A (0-30m): minute with ticks 100.00 and 100.25 (same 4-tick row 99.75..100.50? ticks 400,401 -> row 100)
  // Bracket B (30-60m): minute revisiting 100.25 and trading 100.75.
  const minutes = [
    {
      ...minute(startSec + 60, [
        [100, 4, 2],
        [100.25, 1, 3],
      ]),
      sessionKey: 'rth:2023-11-14',
      sessionKind: 'rth',
      sessionDate: '2023-11-14',
      sessionStartMs,
      sessionEndMs: sessionStartMs + 7.5 * 3600_000,
    },
    {
      ...minute(startSec + 30 * 60 + 60, [
        [100.25, 2, 2],
        [100.75, 0, 5],
      ], { open: 100.25, high: 100.75, low: 100.25, close: 100.75 }),
      sessionKey: 'rth:2023-11-14',
      sessionKind: 'rth',
      sessionDate: '2023-11-14',
      sessionStartMs,
      sessionEndMs: sessionStartMs + 7.5 * 3600_000,
    },
  ];
  const settings1 = normalizeSettings({ tpo: { letterTicks: 1 } }).tpo;
  const p1 = buildTpoSessionProfile(
    {
      sessionKey: 'rth:2023-11-14',
      sessionKind: 'rth',
      sessionDate: '2023-11-14',
      sessionStartMs,
      sessionEndMs: minutes[0].sessionEndMs,
      minutes,
    },
    instrument,
    settings1,
  );
  assert.equal(p1.letterTicks, 1);
  assert.equal(p1.brackets.length, 2);
  assert.equal(p1.brackets[0].letter, 'A');
  assert.equal(p1.brackets[1].letter, 'B');
  assert.equal(p1.rows.length, 4); // 100, 100.25, 100.50 empty, 100.75
  const row100 = p1.rows.find((row) => row.price === 100);
  assert.deepEqual(row100.letters, [0]);
  assert.equal(row100.tpoCount, 1);
  const row10025 = p1.rows.find((row) => row.price === 100.25);
  assert.deepEqual(row10025.letters, [0, 1]);
  assert.equal(row10025.tpoCount, 2);
  assert.equal(row10025.volume, 8); // 4 + 4 from both brackets
  assert.equal(p1.rows.find((row) => row.price === 100.5).tpoCount, 0);
  assert.equal(p1.tpoCount, 4);
  // Profile POC/VA indices are actual rowIndex values (not array positions)
  // so renderers can map them directly onto price rows.
  const pocRow = p1.rows.find((row) => row.rowIndex === p1.pocRowIndex);
  const valRow = p1.rows.find((row) => row.rowIndex === p1.valRowIndex);
  const vahRow = p1.rows.find((row) => row.rowIndex === p1.vahRowIndex);
  assert.equal(pocRow?.price, p1.pocPrice);
  assert.equal(valRow?.price, p1.val);
  assert.equal(vahRow?.price, p1.vah);

  const settings4 = normalizeSettings({ tpo: { letterTicks: 4 } }).tpo;
  const p4 = buildTpoSessionProfile(
    {
      sessionKey: 'rth:2023-11-14',
      sessionKind: 'rth',
      sessionDate: '2023-11-14',
      sessionStartMs,
      sessionEndMs: minutes[0].sessionEndMs,
      minutes,
    },
    instrument,
    settings4,
  );
  assert.equal(p4.letterTicks, 4);
  // 100, 100.25 and 100.75 all fall in one 4-tick row [100.00..100.75] and
  // bracket A visits it twice (100 and 100.25) but counts once.
  assert.equal(p4.rows.length, 1);
  assert.equal(p4.rows[0].rowIndex, 100);
  assert.deepEqual(p4.rows[0].letters, [0, 1]);
  assert.equal(p4.rows[0].tpoCount, 2);
  assert.equal(p4.rows[0].volume, 19);
  assert.equal(p4.rows[0].priceLow, 100);
  assert.equal(p4.rows[0].priceHigh, 100.75);

  const settings2 = normalizeSettings({ tpo: { letterTicks: 2 } }).tpo;
  const p2 = buildTpoSessionProfile(
    {
      sessionKey: 'rth:2023-11-14',
      sessionKind: 'rth',
      sessionDate: '2023-11-14',
      sessionStartMs,
      sessionEndMs: minutes[0].sessionEndMs,
      minutes,
    },
    instrument,
    settings2,
  );
  // 100/100.25 -> row [100.00..100.25]; 100.75 -> row [100.50..100.75]
  assert.equal(p2.rows.length, 2);
  const grouped2 = p2.rows.find((row) => row.priceLow === 100);
  assert.deepEqual(grouped2.letters, [0, 1]);
  assert.equal(grouped2.priceHigh, 100.25);
});

test('TPO singles require at least one 2+ TPO row above and below; IB/OR use true traded prices', () => {
  const sessionStartMs = 1_700_000_000_000;
  const startSec = sessionStartMs / 1000;
  const base = {
    sessionKey: 'rth:2023-11-14',
    sessionKind: 'rth',
    sessionDate: '2023-11-14',
    sessionStartMs,
    sessionEndMs: sessionStartMs + 7.5 * 3600_000,
  };
  const mk = (offsetSec, cells, ohlc) => ({
    ...minute(startSec + offsetSec, cells, ohlc),
    ...base,
  });
  // Bracket A touches 100.00, 100.25, 100.50, 100.75, 101.00
  // Bracket B touches 100.25..100.75 (creates 2-count rows); 100.50 has a gap?
  // Build counts: 99.75=1 (extreme low not single), 100=2, 100.25=2, 100.5=1 (single), 100.75=2, 101=1 (extreme high not single)
  const minutes = [
    mk(0, [
      [99.75, 1, 0],
      [100, 1, 0],
      [100.25, 1, 0],
      [100.5, 1, 0],
      [100.75, 1, 0],
      [101, 1, 0],
    ], { open: 101, high: 101, low: 99.75, close: 99.75 }),
    mk(30 * 60, [
      [100, 1, 0],
      [100.25, 1, 0],
      [100.75, 1, 0],
    ], { open: 100, high: 100, low: 100, close: 100 }),
  ];
  const profile = buildTpoSessionProfile(
    { ...base, minutes },
    instrument,
    normalizeSettings({ tpo: { letterTicks: 1 } }).tpo,
  );
  const counts = Object.fromEntries(profile.rows.map((row) => [row.price, row.tpoCount]));
  assert.equal(counts[99.75], 1);
  assert.equal(counts[100], 2);
  assert.equal(counts[100.25], 2);
  assert.equal(counts[100.5], 1);
  assert.equal(counts[100.75], 2);
  assert.equal(counts[101], 1);
  const singles = [...profile.singlesRowIndices].map((rowIndex) => profile.rows.find((row) => row.rowIndex === rowIndex).price);
  assert.deepEqual(singles, [100.5]); // extremes are not singles
  assert.deepEqual(profile.ib, { high: 101, low: 99.75 });
  assert.deepEqual(profile.or, { high: 101, low: 99.75 });
  assert.equal(profile.high, 101);
  assert.equal(profile.low, 99.75);
});

test('computeTpoViewport keeps letters readable and scrolls instead of shrinking', () => {
  // 500 rows in 700px would be 1.4px/row if fitted: must keep readable
  // letters, become scrollable, and center around the anchor row.
  const letters = computeTpoViewport({
    minRow: 3000,
    maxRow: 3499,
    plotHeight: 700,
    plotTop: 42,
    zoomPx: null,
    displayMode: 'letters',
    topRow: null,
    anchorRow: 3300,
  });
  assert.equal(letters.pxPerRow, TPO_LETTER_MIN_ROW_HEIGHT);
  assert.equal(letters.overflow, true);
  assert.equal(letters.gridTop, 42);
  assert.ok(letters.topRow > 3300 && letters.topRow <= 3499);
  assert.ok(letters.visibleMinRow >= 3000);
  assert.ok(letters.visibleMinRow < 3300);
  // Initial view stays within chart bounds.
  const clampedTop = computeTpoViewport({
    minRow: 3000,
    maxRow: 3499,
    plotHeight: 700,
    plotTop: 42,
    displayMode: 'letters',
    topRow: 99999,
    anchorRow: 3300,
  });
  assert.equal(clampedTop.topRow, 3499);
  // Few rows fit -> all shown, centered and capped at 36px.
  const small = computeTpoViewport({
    minRow: 100,
    maxRow: 104,
    plotHeight: 700,
    plotTop: 42,
    displayMode: 'letters',
    anchorRow: 104,
  });
  assert.equal(small.overflow, false);
  assert.equal(small.pxPerRow, 36);
  assert.equal(small.topRow, 104);
  assert.ok(small.gridTop > 42);
  // Blocks mode can fit more rows before scrolling.
  const blocks = computeTpoViewport({
    minRow: 0,
    maxRow: 109,
    plotHeight: 700,
    plotTop: 42,
    displayMode: 'blocks',
    anchorRow: 109,
  });
  assert.ok(blocks.pxPerRow >= 6 && blocks.pxPerRow < 7);
  assert.equal(blocks.overflow, false);
  const tooManyBlocks = computeTpoViewport({
    minRow: 0,
    maxRow: 139,
    plotHeight: 700,
    plotTop: 42,
    displayMode: 'blocks',
    anchorRow: 139,
  });
  assert.equal(tooManyBlocks.pxPerRow, 6);
  assert.equal(tooManyBlocks.overflow, true);
  // Manual zoom clamps to the minimum zoom height.
  const zoomed = computeTpoViewport({
    minRow: 0,
    maxRow: 500,
    plotHeight: 700,
    plotTop: 42,
    zoomPx: 0.2,
    displayMode: 'letters',
    topRow: 400,
    anchorRow: 500,
  });
  assert.equal(zoomed.pxPerRow, TPO_MIN_ROW_HEIGHT);
  assert.equal(zoomed.overflow, true);
  assert.equal(zoomed.topRow, 400);
});

test('buildTpoProfiles filters sessions and honors maxSessions', () => {
  const baseMs = 1_700_000_000_000;
  const minutes = [];
  for (let s = 0; s < 3; s += 1) {
    const startMs = baseMs + s * 86_400_000;
    minutes.push({
      ...minute(startMs / 1000, [[100 + s, 1, 1]]),
      sessionKey: `rth:day${s}`,
      sessionKind: 'rth',
      sessionDate: `2023-11-1${s}`,
      sessionStartMs: startMs,
      sessionEndMs: startMs + 7.5 * 3600_000,
    });
    minutes.push({
      ...minute(startMs / 1000 + 17 * 3600, [[101 + s, 1, 0]]),
      sessionKey: `evening:day${s}`,
      sessionKind: 'evening',
      sessionDate: `2023-11-1${s}`,
      sessionStartMs: startMs + 17 * 3600_000,
      sessionEndMs: startMs + 32.5 * 3600_000,
    });
  }
  const all = buildTpoProfiles(minutes, instrument, normalizeSettings({ tpo: { maxSessions: 6 } }).tpo);
  assert.equal(all.length, 6);
  const rth = buildTpoProfiles(
    minutes,
    instrument,
    normalizeSettings({ tpo: { sessions: 'rth', maxSessions: 6 } }).tpo,
  );
  assert.equal(rth.length, 3);
  assert.ok(rth.every((profile) => profile.sessionKind === 'rth'));
  const limited = buildTpoProfiles(minutes, instrument, normalizeSettings({ tpo: { maxSessions: 2 } }).tpo);
  assert.equal(limited.length, 2);
  assert.equal(limited[1].sessionDate, '2023-11-12');
});

test('settings normalization and localStorage persistence', () => {
  const normalized = normalizeSettings({
    footprint: {
      rotationTicks: 999,
      ticksPerRow: 3,
      source: 'bad',
      historySessions: 2,
      rightMarginBars: 99,
    },
    tpo: { letterTicks: 2, valueAreaPercent: 200, sessions: 'evening' },
  });
  assert.equal(normalized.footprint.rotationTicks, DEFAULT_SETTINGS.footprint.rotationTicks);
  assert.equal(normalized.footprint.ticksPerRow, 1);
  assert.equal(normalized.footprint.source, 'rotation');
  assert.equal(normalized.footprint.historySessions, 2);
  assert.equal(normalized.footprint.rightMarginBars, DEFAULT_SETTINGS.footprint.rightMarginBars);
  assert.equal(normalized.version, SETTINGS_VERSION);
  assert.equal(normalized.tpo.maxSessions, DEFAULT_SETTINGS.tpo.maxSessions);
  assert.equal(normalized.tpo.maxSessions, 2);
  assert.equal(DEFAULT_SETTINGS.tpo.letterTicks, 4);
  // Legacy stored settings migrate the old unreadable TPO defaults while
  // preserving explicit non-legacy choices.
  const legacyStore = {
    getItem: () => JSON.stringify({ tpo: { maxSessions: 6, letterTicks: 1, bracketMinutes: 15 }, footprint: { rotationTicks: 7 } }),
    setItem: () => {},
  };
  const migrated = loadSettings(legacyStore);
  assert.equal(migrated.tpo.maxSessions, 2);
  assert.equal(migrated.tpo.letterTicks, 4);
  assert.equal(migrated.tpo.bracketMinutes, 15);
  assert.equal(migrated.footprint.rotationTicks, 7);
  const explicitStore = {
    getItem: () =>
      JSON.stringify({ version: SETTINGS_VERSION, tpo: { maxSessions: 6, letterTicks: 1 } }),
    setItem: () => {},
  };
  const explicit = loadSettings(explicitStore);
  assert.equal(explicit.tpo.maxSessions, 6);
  assert.equal(explicit.tpo.letterTicks, 1);
  assert.equal(normalized.tpo.letterTicks, 2);
  assert.equal(normalized.tpo.valueAreaPercent, 70);
  assert.equal(normalized.tpo.sessions, 'evening');
  const store = new Map();
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
  };
  saveSettings(storage, normalized);
  assert.ok(store.has(SETTINGS_STORAGE_KEY));
  const loaded = loadSettings(storage);
  assert.deepEqual(loaded, normalized);
});
