import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp, type AppInstance } from '../../src/app.js';
import type { AppConfig } from '../../src/config.js';
import { createLogger } from '../../src/logging.js';
import { RProtocolProvider } from '../../src/providers/rprotocol/rprotocolProvider.js';
import { FakeRithmicServer } from '../helpers/fakeRithmicServer.js';

const silent = createLogger('silent');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('full app: RTH volume profile seed, live VPOC updates, REST and WS valueArea', async (t) => {
  // Wednesday 2026-12-16 10:00:05 CT (CST) -> accumulating RTH session.
  const nowMs = Date.UTC(2026, 11, 16, 16, 0, 5);
  const sessionStartSec = Date.UTC(2026, 11, 16, 14, 30, 0) / 1000;
  const prevSessionStartSec = Date.UTC(2026, 11, 15, 23, 0, 0) / 1000; // Tue 17:00 CT evening
  const prevRthStartSec = Date.UTC(2026, 11, 15, 14, 30, 0) / 1000; // Tue 08:30 CT RTH
  const cutoffSec = Math.floor(nowMs / 1000);
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rithmic-probabilities-'));
  const fixturePath = path.join(fixtureDir, 'conditional_probabilities.md');
  fs.writeFileSync(
    fixturePath,
    [
      '# Opening statistics: touch rates (conditional on open bucket)',
      '',
      '**Sample:** test fixture.',
      '',
      '## Section 1 — P(touch | open bucket)',
      '',
      '| Label | HOR (n=2) | LOR (n=2) | HIR (n=2) | LIR (n=2) |',
      '|---|---|---|---|---|',
      '| IBH | 50% (1) | 50% (1) | 50% (1) | 50% (1) |',
      '| IBH or IBL | 75% (3) | 75% (3) | 75% (3) | 75% (3) |',
      '| ONH & ONL | 10% (1) | 10% (1) | 10% (1) | 10% (1) |',
      '',
      '## Section 2 — Level hit probabilities',
      '',
      '| CAT | LEVEL | In Value | Out Value | Gap Up | Gap Down |',
      '|---|---|---|---|---|---|',
      '| ETH | Overnight High | 70% | 70% | 80% | 40% |',
      '| IB | IB High | 60% | 60% | 60% | 60% |',
      '| PREV_RTH | Previous RTH Close | 50% | 50% | 50% | 50% |',
    ].join('\n'),
  );
  const currentMinuteStart = Math.floor(cutoffSec / 60) * 60;
  const nativeEndSec = currentMinuteStart;

  const server = new FakeRithmicServer({
    historyFrames: (_request, id) => [{ user_msg: [id], rq_handler_rp_code: [], rp_code: ['0'] }],
    volumeProfileFrames: (request, id) => {
      if (request.start_index === prevRthStartSec) {
        return [
          {
            user_msg: [id],
            rq_handler_rp_code: ['0'],
            rp_code: [],
            symbol: 'ESH7',
            exchange: 'CME',
            period: '1',
            marker: prevRthStartSec + 60,
            num_trades: 2,
            volume: 15,
            bid_volume: 8,
            ask_volume: 7,
            open_price: 6980,
            high_price: 6985,
            low_price: 6975,
            close_price: 6982,
            profile_price: [6980],
            profile_no_aggressor_volume_64: [0],
            profile_bid_volume_64: [8],
            profile_ask_volume_64: [7],
          },
          { user_msg: [id], rq_handler_rp_code: [], rp_code: ['0'] },
        ];
      }
      if (request.start_index === prevSessionStartSec) {
        return [
          {
            user_msg: [id],
            rq_handler_rp_code: ['0'],
            rp_code: [],
            symbol: 'ESH7',
            exchange: 'CME',
            period: '1',
            marker: prevSessionStartSec + 60,
            num_trades: 2,
            volume: 12,
            bid_volume: 6,
            ask_volume: 6,
            open_price: 6995,
            high_price: 6995,
            low_price: 6995,
            close_price: 6995,
            profile_price: [6995],
            profile_no_aggressor_volume_64: [0],
            profile_bid_volume_64: [6],
            profile_ask_volume_64: [6],
          },
          { user_msg: [id], rq_handler_rp_code: [], rp_code: ['0'] },
        ];
      }
      assert.equal(request.start_index, sessionStartSec);
      return [
        {
          user_msg: [id],
          rq_handler_rp_code: ['0'],
          rp_code: [],
          symbol: 'ESH7',
          exchange: 'CME',
          period: '1',
          marker: sessionStartSec + 60,
          num_trades: 3,
          volume: 12,
          bid_volume: 5,
          ask_volume: 7,
          open_price: 7000,
          high_price: 7000.5,
          low_price: 7000,
          close_price: 7000.25,
          profile_price: [7000, 7000.5],
          profile_no_aggressor_volume_64: [0, 0],
          profile_bid_volume_64: [5, 1],
          profile_ask_volume_64: [5, 1],
        },
        { user_msg: [id], rq_handler_rp_code: [], rp_code: ['0'] },
      ];
    },
    tickReplayFrames: (request, id) => {
      assert.equal(request.start_index, nativeEndSec);
      assert.equal(request.finish_index, cutoffSec);
      return [
        {
          user_msg: [id],
          rq_handler_rp_code: ['0'],
          rp_code: [],
          symbol: 'ESH7',
          exchange: 'CME',
          type: 1,
          sub_type: 1,
          type_specifier: '1',
          data_bar_seq_num: ['p1'],
          num_trades: 1,
          volume: 5,
          bid_volume: 0,
          ask_volume: 5,
          open_price: 7001,
          close_price: 7001,
          high_price: 7001,
          low_price: 7001,
          data_bar_ssboe: [cutoffSec - 1, cutoffSec],
          data_bar_usecs: [0, 0],
        },
        { user_msg: [id], rq_handler_rp_code: [], rp_code: ['0'] },
      ];
    },
    onSubscribe: (_info, message) => {
      if (message.symbol !== 'ESH7') return;
      const pushTrade = (sec: number, usec: number, price: number, size: number, volume: number, isSnapshot = false) =>
        server.pushTicker('LastTrade', {
          symbol: 'ESH7',
          exchange: 'CME',
          presence_bits: 1 | 8,
          ...(isSnapshot ? { is_snapshot: true } : {}),
          trade_price: price,
          trade_size_64: size,
          aggressor: 1,
          volume,
          ssboe: sec,
          usecs: usec,
        });
      pushTrade(cutoffSec - 10, 0, 6999, 1, 1000, true); // snapshot seed
      pushTrade(cutoffSec, 500_000, 7001, 2, 1001); // inside cutoff second: already in history seed
      pushTrade(cutoffSec + 1, 0, 7002, 4, 1005); // buffered live trade after cutoff
      server.pushTicker('OrderBook', {
        symbol: 'ESH7',
        exchange: 'CME',
        presence_bits: 3,
        update_type: 3,
        bid_price: [6999.5],
        bid_size_64: [5],
        bid_orders: [1],
        impl_bid_size_64: [0],
        ask_price: [6999.75],
        ask_size_64: [4],
        ask_orders: [1],
        impl_ask_size_64: [0],
        ssboe: cutoffSec,
        usecs: 0,
      });
    },
  });
  await server.start();
  const logger = silent;
  const provider = new RProtocolProvider({
    wsUrl: server.url,
    systemName: 'Rithmic Test',
    user: 'test-user',
    password: 'test-pass',
    symbolMode: 'explicit',
    symbol: 'ESH7',
    exchange: 'CME',
    historyHours: 0.1,
    periodSec: 60,
    logger,
    reconnectBaseMs: 30,
    reconnectMaxMs: 80,
    requestTimeoutMs: 1000,
    historyWaitMs: 800,
    historyPageLimit: 10,
  });
  const config: AppConfig = {
    host: '127.0.0.1',
    port: 0,
    provider: 'rprotocol',
    logLevel: 'silent',
    barPeriodSec: 60,
    historyHours: 0.1,
    uiPushHz: 20,
    topBookLevels: 5,
    maxBars: 5000,
  };
  const instance = createApp({
    config,
    provider,
    logger,
    now: () => nowMs,
    sleep: async () => undefined,
    conditionalProbabilitiesFile: fixturePath,
  });
  let ws: WebSocket | undefined;
  t.after(async () => {
    try {
      ws?.terminate();
    } catch {
      // ignore
    }
    await instance.stop();
    await server.close();
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });
  await instance.start();
  const port = (instance.httpServer.address() as AddressInfo).port;

  const pollDeadline = Date.now() + 3000;
  let va: any = null;
  while (Date.now() < pollDeadline) {
    const response = await fetch(`http://127.0.0.1:${port}/api/value-area?levels=1`);
    const body = (await response.json()) as any;
    va = body.valueArea;
    if (va && va.totalVolume === 21) break;
    await sleep(15);
  }
  assert.equal(va.sessionKind, 'rth');
  assert.equal(va.sessionDate, '2026-12-16');
  assert.equal(va.phase, 'accumulating');
  assert.equal(va.complete, true);
  assert.equal(va.source, 'rithmic-profile+ticks');
  assert.equal(va.vpoc, 7000);
  assert.equal(va.vah, 7001);
  assert.equal(va.val, 7000);
  assert.equal(va.totalVolume, 21);
  assert.deepEqual(va.vpocHistory, [{ timeMs: sessionStartSec * 1000, price: 7000 }]);

  const levelsBody = (await (await fetch(`http://127.0.0.1:${port}/api/value-area?levels=1`)).json()) as any;
  assert.deepEqual(levelsBody.levels, [
    { price: 7000, volume: 10 },
    { price: 7000.5, volume: 2 },
    { price: 7001, volume: 5 },
    { price: 7002, volume: 4 },
  ]);
  assert.equal(levelsBody.previousValueArea?.sessionKind, 'evening');
  assert.equal(levelsBody.previousValueArea?.sessionDate, '2026-12-15');
  assert.equal(levelsBody.previousValueArea?.vpoc, 6995);
  assert.equal(levelsBody.previousValueArea?.vah, 6995);
  assert.equal(levelsBody.previousValueArea?.val, 6995);
  assert.equal(levelsBody.previousValueArea?.totalVolume, 12);

  const snapshotBody = (await (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).json()) as any;
  assert.equal(snapshotBody.valueArea.vpoc, 7000);
  assert.equal(snapshotBody.valueArea.complete, true);
  assert.deepEqual(snapshotBody.valueArea.vpocHistory, [{ timeMs: sessionStartSec * 1000, price: 7000 }]);
  assert.deepEqual(snapshotBody.valueAreaLevels, levelsBody.levels);
  assert.equal(snapshotBody.previousValueArea.vpoc, 6995);
  assert.equal(snapshotBody.sessionProfiles.length, 3);
  assert.equal(snapshotBody.sessionProfiles[0].sessionKind, 'rth');
  assert.equal(snapshotBody.sessionProfiles[0].sessionDate, '2026-12-15');
  assert.equal(snapshotBody.sessionProfiles[0].previous, false);
  assert.equal(snapshotBody.sessionProfiles[0].vpoc, 6980);
  assert.equal(snapshotBody.sessionProfiles[1].sessionKind, 'evening');
  assert.equal(snapshotBody.sessionProfiles[1].previous, true);
  assert.equal(snapshotBody.sessionProfiles[1].vpoc, 6995);
  assert.equal(snapshotBody.sessionProfiles[2].sessionKind, 'rth');
  assert.equal(snapshotBody.sessionProfiles[2].active, true);
  assert.equal(snapshotBody.sessionProfiles[2].vpoc, 7000);
  assert.equal(snapshotBody.sessionProfiles[2].levels.length, 4);

  const sessionLevels = snapshotBody.sessionLevels;
  assert.equal(sessionLevels.activeKind, 'rth');
  assert.equal(sessionLevels.eth.sessionDate, '2026-12-15');
  assert.equal(sessionLevels.eth.open, 6995);
  assert.equal(sessionLevels.eth.high, 6995);
  assert.equal(sessionLevels.eth.low, 6995);
  assert.equal(sessionLevels.eth.mid, 6995);
  assert.equal(sessionLevels.eth.poc, 6995);
  assert.equal(sessionLevels.eth.vah, 6995);
  assert.equal(sessionLevels.eth.val, 6995);
  assert.equal(sessionLevels.eth.active, false);
  assert.equal(sessionLevels.rth.sessionDate, '2026-12-16');
  assert.equal(sessionLevels.rth.active, true);
  assert.equal(sessionLevels.rth.open, 7000);
  assert.equal(sessionLevels.rth.high, 7002);
  assert.equal(sessionLevels.rth.low, 7000);
  assert.equal(sessionLevels.rth.mid, 7001);
  assert.equal(sessionLevels.rth.close, 7002);
  assert.equal(sessionLevels.rth.ibh, 7000.5);
  assert.equal(sessionLevels.rth.ibl, 7000);
  assert.equal(sessionLevels.rth.ibMid, 7000.25);
  assert.equal(sessionLevels.rth.ibRange, 0.5);
  assert.equal(sessionLevels.rth.ibHigh15x, 7000.75);
  assert.equal(sessionLevels.rth.ibLow15x, 6999.75);
  assert.equal(sessionLevels.rth.ibHigh2x, 7001);
  assert.equal(sessionLevels.rth.ibLow2x, 6999.5);
  assert.equal(sessionLevels.rth.ibEndMs, Date.UTC(2026, 11, 16, 15, 30, 0)); // 09:30 CT
  assert.ok(Math.abs(sessionLevels.rth.vwap - 147014 / 21) < 1e-9);
  assert.equal(sessionLevels.rth.complete, true);
  assert.equal(sessionLevels.fullVwap.complete, true);
  assert.ok(Math.abs(sessionLevels.fullVwap.value - 230954 / 33) < 1e-9);
  assert.equal(sessionLevels.fullVwap.sessionStartMs, prevSessionStartSec * 1000);
  assert.equal(sessionLevels.fullVwap.sessionEndMs, Date.UTC(2026, 11, 16, 22, 0, 0));
  assert.equal(sessionLevels.rthVwapSeries.length, 2);
  const activeSeries = sessionLevels.rthVwapSeries.find((series: any) => series.active);
  assert.equal(activeSeries?.sessionKey, 'rth:2026-12-16');
  assert.equal(activeSeries?.points.length, 2);
  assert.ok(Math.abs(activeSeries.points[1].value - 147014 / 21) < 1e-9);

  const rthStudy = snapshotBody.rthStudy;
  assert.equal(rthStudy.phase, 'live');
  assert.equal(rthStudy.rthSessionDate, '2026-12-16');
  assert.equal(rthStudy.regime, 'gap_up');
  assert.deepEqual(rthStudy.prevRth, {
    open: 6980,
    high: 6985,
    low: 6975,
    mid: 6980,
    close: 6982,
    poc: 6980,
    vah: 6980,
    val: 6980,
  });
  assert.equal(rthStudy.eth.open, 6995);
  assert.equal(rthStudy.eth.vah, 6995);
  assert.equal(rthStudy.ib.high, 7000.5);
  assert.equal(rthStudy.ib.low, 7000);
  assert.equal(rthStudy.ib.mid, 7000.25);
  assert.equal(rthStudy.ib.high15x, 7000.75);
  assert.equal(rthStudy.ib.low15x, 6999.75);
  assert.equal(rthStudy.range.rthOpen, 7000);
  assert.equal(rthStudy.range.rthHigh, 7002);
  assert.equal(rthStudy.range.rthLow, 7000);
  assert.equal(rthStudy.range.postIbHigh, 7002);
  assert.equal(rthStudy.range.postIbLow, 7001);
  // Hit/exceed in RTH: upper targets are already crossed by the live 7002 print;
  // mid targets below the RTH range require trade-through and stay uncrossed.
  assert.equal(rthStudy.touched.ibHigh, true);
  assert.equal(rthStudy.touched.ibLow, false);
  assert.equal(rthStudy.touched.ibHigh15x, true);
  assert.equal(rthStudy.touched.ibLow15x, false);
  assert.equal(rthStudy.touched.ibHigh2x, true);
  assert.equal(rthStudy.touched.ibLow2x, false);
  assert.equal(rthStudy.touched.ethHigh, true);
  assert.equal(rthStudy.touched.ethLow, false);
  assert.equal(rthStudy.touched.ethMid, false);
  assert.equal(rthStudy.touched.ethPoc, false);
  assert.equal(rthStudy.touched.prevRthHigh, true);
  assert.equal(rthStudy.touched.prevRthClose, false);

  const probsBody = (await (await fetch(`http://127.0.0.1:${port}/api/conditional-probabilities`)).json()) as any;
  assert.equal(probsBody.available, true);
  assert.equal(probsBody.report.title, 'Opening statistics: touch rates (conditional on open bucket)');
  const firstTable = probsBody.report.blocks.find((block: any) => block.type === 'table')?.table;
  const secondTable = probsBody.report.blocks.filter((block: any) => block.type === 'table')[1]?.table;
  assert.equal(firstTable.kind, 'touch-by-open-bucket');
  assert.deepEqual(
    firstTable.rows.map((row: any) => [row.cells[0], row.targetKeys, row.hitMode]),
    [
      ['IBH', ['ibHigh'], 'single'],
      ['IBH or IBL', ['ibHigh', 'ibLow'], 'or'],
      ['ONH & ONL', ['ethHigh', 'ethLow'], 'and'],
    ],
  );
  assert.equal(secondTable.kind, 'level-hit-by-regime');
  assert.deepEqual(secondTable.headerRegimeKeys, [null, null, 'in_value', 'out_value', 'gap_up', 'gap_down']);
  assert.deepEqual(
    secondTable.rows.map((row: any) => [row.cells[1], row.targetKeys, row.hitMode]),
    [
      ['Overnight High', ['ethHigh'], 'single'],
      ['IB High', ['ibHigh'], 'single'],
      ['Previous RTH Close', ['prevRthClose'], 'single'],
    ],
  );
  assert.equal(probsBody.rthStudy.regime, 'gap_up');
  assert.equal(probsBody.rthStudy.touched.ibHigh, true);

  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const wsMessages: any[] = [];
  ws.on('message', (data) => wsMessages.push(JSON.parse(String(data))));
  await new Promise<void>((resolve, reject) => {
    ws?.once('open', () => resolve());
    ws?.once('error', reject);
  });
  const waitForMessage = (predicate: (m: any) => boolean, label: string) =>
    new Promise<any>((resolve, reject) => {
      const start = Date.now();
      const timer = setInterval(() => {
        const found = wsMessages.find(predicate);
        if (found) {
          clearInterval(timer);
          resolve(found);
        } else if (Date.now() - start > 1500) {
          clearInterval(timer);
          reject(new Error(`Timed out waiting for ${label}`));
        }
      }, 10);
    });

  const initial = await waitForMessage((m) => m.type === 'snapshot', 'valueArea snapshot');
  assert.equal(initial.snapshot.valueArea.vpoc, 7000);
  assert.equal(initial.snapshot.valueArea.totalVolume, 21);
  assert.deepEqual(initial.snapshot.valueArea.vpocHistory, [
    { timeMs: sessionStartSec * 1000, price: 7000 },
  ]);
  assert.equal(initial.snapshot.previousValueArea.vpoc, 6995);
  assert.equal(initial.snapshot.valueAreaLevels.length, 4);
  assert.equal(initial.snapshot.sessionLevels.rth.high, 7002);
  assert.equal(initial.snapshot.sessionLevels.rth.ibh, 7000.5);
  assert.equal(initial.snapshot.sessionLevels.fullVwap.complete, true);
  assert.equal(initial.snapshot.rthStudy.phase, 'live');
  assert.equal(initial.snapshot.rthStudy.touched.ibHigh, true);

  // Live trade pushes 7002 to 12 contracts -> new VPOC immediately.
  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 8,
    trade_price: 7002,
    trade_size_64: 8,
    aggressor: 1,
    volume: 1013,
    ssboe: cutoffSec + 2,
    usecs: 0,
  });
  const updated = await waitForMessage(
    (m) => m.type === 'state' && m.state.valueArea?.vpoc === 7002 && m.state.valueArea?.totalVolume === 29,
    'live VPOC update',
  );
  assert.equal(updated.state.valueArea.vah, 7002);
  assert.equal(updated.state.valueArea.val, 7000);
  assert.equal(updated.state.valueArea.phase, 'accumulating');
  assert.deepEqual(updated.state.valueArea.vpocHistory, [
    { timeMs: sessionStartSec * 1000, price: 7000 },
    { timeMs: (cutoffSec + 2) * 1000, price: 7002 },
  ]);
  assert.deepEqual(updated.state.valueAreaLevels.find((level: any) => level.price === 7002), {
    price: 7002,
    volume: 12,
  });
  assert.equal(updated.state.previousValueArea.vpoc, 6995);
  assert.equal(updated.state.sessionLevels.rth.high, 7002);
  assert.equal(updated.state.sessionLevels.rth.ibh, 7000.5);
  assert.equal(updated.state.sessionLevels.rth.ibRange, 0.5);
  assert.ok(Math.abs(updated.state.sessionLevels.rth.vwap - 203030 / 29) < 1e-9);
  assert.ok(Math.abs(updated.state.sessionLevels.fullVwap.value - 286970 / 41) < 1e-9);
  assert.ok(
    Math.abs(
      updated.state.sessionLevels.rthVwapSeries.find((series: any) => series.active).points.at(-1).value -
        203030 / 29,
    ) < 1e-9,
  );
  assert.equal(updated.state.rthStudy.regime, 'gap_up');
  assert.equal(updated.state.rthStudy.touched.ibHigh, true);
  assert.equal(updated.state.rthStudy.touched.ibLow, false);
  ws.close();
});

test('full app: 08:30 CT boundary archives the evening profile and resets RTH empty', async (t) => {
  const thursdayOpen = Date.UTC(2026, 11, 17, 14, 30, 0); // Thu 08:30:00 CT
  const eveningStartSec = Date.UTC(2026, 11, 16, 23, 0, 0) / 1000; // Wed 17:00 CT
  const wedRthStartSec = Date.UTC(2026, 11, 16, 14, 30, 0) / 1000;
  const startReal = Date.now();
  const startFake = thursdayOpen - 600; // 08:29:59.400 CT
  const now = () => startFake + (Date.now() - startReal);

  const server = new FakeRithmicServer({
    historyFrames: (_request, id) => [{ user_msg: [id], rq_handler_rp_code: [], rp_code: ['0'] }],
    volumeProfileFrames: (request, id) => {
      if (request.start_index === eveningStartSec) {
        return [
          {
            user_msg: [id],
            rq_handler_rp_code: ['0'],
            rp_code: [],
            symbol: 'ESH7',
            exchange: 'CME',
            period: '1',
            marker: eveningStartSec + 60,
            num_trades: 2,
            volume: 10,
            bid_volume: 5,
            ask_volume: 5,
            open_price: 7050,
            high_price: 7050,
            low_price: 7050,
            close_price: 7050,
            profile_price: [7050],
            profile_no_aggressor_volume_64: [0],
            profile_bid_volume_64: [5],
            profile_ask_volume_64: [5],
          },
          { user_msg: [id], rq_handler_rp_code: [], rp_code: ['0'] },
        ];
      }
      assert.equal(request.start_index, wedRthStartSec);
      return [
        {
          user_msg: [id],
          rq_handler_rp_code: ['0'],
          rp_code: [],
          symbol: 'ESH7',
          exchange: 'CME',
          period: '1',
          marker: wedRthStartSec + 60,
          num_trades: 2,
          volume: 20,
          bid_volume: 10,
          ask_volume: 10,
          open_price: 7000,
          high_price: 7000,
          low_price: 7000,
          close_price: 7000,
          profile_price: [7000],
          profile_no_aggressor_volume_64: [0],
          profile_bid_volume_64: [10],
          profile_ask_volume_64: [10],
        },
        { user_msg: [id], rq_handler_rp_code: [], rp_code: ['0'] },
      ];
    },
    onSubscribe: (_info, message) => {
      if (message.symbol !== 'ESH7') return;
      const sec = Math.floor(now() / 1000);
      server.pushTicker('OrderBook', {
        symbol: 'ESH7',
        exchange: 'CME',
        presence_bits: 3,
        update_type: 3,
        bid_price: [6999.5],
        bid_size_64: [5],
        bid_orders: [1],
        impl_bid_size_64: [0],
        ask_price: [6999.75],
        ask_size_64: [4],
        ask_orders: [1],
        impl_ask_size_64: [0],
        ssboe: sec,
        usecs: 0,
      });
    },
  });
  await server.start();
  const provider = new RProtocolProvider({
    wsUrl: server.url,
    systemName: 'Rithmic Test',
    user: 'test-user',
    password: 'test-pass',
    symbolMode: 'explicit',
    symbol: 'ESH7',
    exchange: 'CME',
    historyHours: 0.1,
    periodSec: 60,
    logger: silent,
    reconnectBaseMs: 30,
    reconnectMaxMs: 80,
    requestTimeoutMs: 1000,
    historyWaitMs: 800,
    historyPageLimit: 10,
  });
  const config: AppConfig = {
    host: '127.0.0.1',
    port: 0,
    provider: 'rprotocol',
    logLevel: 'silent',
    barPeriodSec: 60,
    historyHours: 0.1,
    uiPushHz: 20,
    topBookLevels: 5,
    maxBars: 5000,
  };
  const instance = createApp({ config, provider, logger: silent, now, sleep: async () => undefined });
  t.after(async () => {
    await instance.stop();
    await server.close();
  });
  await instance.start();
  const port = (instance.httpServer.address() as AddressInfo).port;
  const getProfile = async () => (await (await fetch(`http://127.0.0.1:${port}/api/value-area`)).json()) as any;

  let body: any = null;
  const seedDeadline = Date.now() + 1500;
  while (Date.now() < seedDeadline) {
    body = await getProfile();
    if (body?.valueArea?.totalVolume === 10 && body?.previousValueArea?.vpoc === 7000) break;
    await sleep(10);
  }
  let va = body.valueArea;
  assert.equal(va.sessionKind, 'evening');
  assert.equal(va.sessionDate, '2026-12-16');
  assert.equal(va.phase, 'accumulating');
  assert.equal(va.vpoc, 7050);
  assert.equal(va.complete, true);
  assert.equal(va.source, 'rithmic-profile');
  assert.deepEqual(va.vpocHistory, [{ timeMs: eveningStartSec * 1000, price: 7050 }]);
  assert.equal(body.previousValueArea.sessionKind, 'rth');
  assert.equal(body.previousValueArea.sessionDate, '2026-12-16');
  assert.equal(body.previousValueArea.vpoc, 7000);
  assert.equal(body.previousValueArea.vah, 7000);
  assert.equal(body.previousValueArea.val, 7000);

  // The boundary timer fires at 08:30 CT: archive evening, reset RTH empty even without a trade.
  const resetDeadline = Date.now() + 2500;
  while (Date.now() < resetDeadline) {
    body = await getProfile();
    va = body.valueArea;
    if (va?.sessionKind === 'rth' && va?.sessionDate === '2026-12-17' && va?.vpoc === null) break;
    await sleep(15);
  }
  assert.equal(va.sessionKind, 'rth');
  assert.equal(va.sessionDate, '2026-12-17');
  assert.equal(va.phase, 'empty');
  assert.equal(va.vpoc, null);
  assert.equal(va.vah, null);
  assert.equal(va.val, null);
  assert.equal(va.totalVolume, 0);
  assert.deepEqual(va.vpocHistory, []);
  assert.equal(body.previousValueArea.sessionKind, 'evening');
  assert.equal(body.previousValueArea.sessionDate, '2026-12-16');
  assert.equal(body.previousValueArea.vpoc, 7050);
  assert.equal(body.previousValueArea.vah, 7050);
  assert.equal(body.previousValueArea.val, 7050);
  assert.equal(body.previousValueArea.totalVolume, 10);

  // First RTH trade of the new session starts a fresh profile while prior evening remains.
  const tradeSec = Math.floor(now() / 1000) + 1;
  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 8,
    trade_price: 7010,
    trade_size_64: 3,
    aggressor: 1,
    volume: 3,
    ssboe: tradeSec,
    usecs: 0,
  });
  const liveDeadline = Date.now() + 1500;
  while (Date.now() < liveDeadline) {
    body = await getProfile();
    va = body.valueArea;
    if (va?.sessionDate === '2026-12-17' && va?.vpoc === 7010) break;
    await sleep(15);
  }
  assert.equal(va.sessionKind, 'rth');
  assert.equal(va.sessionDate, '2026-12-17');
  assert.equal(va.phase, 'accumulating');
  assert.equal(va.vpoc, 7010);
  assert.equal(va.vah, 7010);
  assert.equal(va.val, 7010);
  assert.equal(va.totalVolume, 3);
  assert.equal(va.complete, false);
  assert.equal(va.source, 'live');
  assert.deepEqual(va.vpocHistory, [{ timeMs: tradeSec * 1000, price: 7010 }]);
  assert.equal(body.previousValueArea.vpoc, 7050);
  assert.equal(body.previousValueArea.sessionKind, 'evening');
});

test('full app: REST + browser WebSocket snapshot/state/bars, official bar override, UI assets, no secrets', async (t) => {
  const minuteStart = Math.floor(Date.now() / 60_000) * 60;
  const server = new FakeRithmicServer({
    historyFrames: (_request, id) => [
      {
        rq_handler_rp_code: ['0'],
        rp_code: [],
        user_msg: [id],
        symbol: 'ESH7',
        exchange: 'CME',
        type: 2,
        period: '1',
        marker: minuteStart - 60,
        num_trades: 5,
        volume: 100,
        bid_volume: 40,
        ask_volume: 60,
        open_price: 7000,
        high_price: 7002,
        low_price: 6999,
        close_price: 7001,
      },
      {
        rq_handler_rp_code: ['0'],
        rp_code: [],
        user_msg: [id],
        symbol: 'ESH7',
        exchange: 'CME',
        type: 2,
        period: '1',
        marker: minuteStart,
        num_trades: 6,
        volume: 120,
        bid_volume: 50,
        ask_volume: 70,
        open_price: 7001,
        high_price: 7003,
        low_price: 7000,
        close_price: 7002,
      },
      { rq_handler_rp_code: [], rp_code: ['0'], user_msg: [id] },
    ],
    onSubscribe: (_info, message) => {
      if (message.symbol !== 'ESH7') return;
      server.pushTicker('LastTrade', {
        symbol: 'ESH7',
        exchange: 'CME',
        presence_bits: 1 | 2 | 4 | 8 | 16,
        is_snapshot: true,
        trade_price: 7002,
        trade_size_64: 1,
        aggressor: 1,
        net_change: 5.5,
        percent_change: 0.08,
        volume: 1500,
        vwap: 7001.25,
        ssboe: minuteStart,
        usecs: 0,
      });
      server.pushTicker('BestBidOffer', {
        symbol: 'ESH7',
        exchange: 'CME',
        presence_bits: 7,
        is_snapshot: true,
        bid_price: 7002,
        bid_size_64: 5,
        bid_orders: 2,
        bid_implicit_size_64: 0,
        ask_price: 7002.25,
        ask_size_64: 4,
        ask_orders: 1,
        ask_implicit_size_64: 0,
        lean_price: 7002.1,
        ssboe: minuteStart,
        usecs: 100_000,
      });
      server.pushTicker('OrderBook', {
        symbol: 'ESH7',
        exchange: 'CME',
        presence_bits: 3,
        update_type: 3,
        bid_price: [7001.75, 7002],
        bid_size_64: [3, 5],
        bid_orders: [1, 2],
        impl_bid_size_64: [0, 0],
        ask_price: [7002.25, 7002.5],
        ask_size_64: [4, 6],
        ask_orders: [1, 2],
        impl_ask_size_64: [0, 0],
        ssboe: minuteStart,
        usecs: 150_000,
      });
    },
  });
  await server.start();

  const provider = new RProtocolProvider({
    wsUrl: server.url,
    systemName: 'Rithmic Test',
    user: 'test-user',
    password: 'test-pass',
    symbolMode: 'explicit',
    symbol: 'ESH7',
    exchange: 'CME',
    historyHours: 0.1,
    periodSec: 60,
    logger: silent,
    reconnectBaseMs: 30,
    reconnectMaxMs: 80,
    requestTimeoutMs: 1000,
    historyWaitMs: 800,
    historyPageLimit: 10,
  });
  const config: AppConfig = {
    host: '127.0.0.1',
    port: 0,
    provider: 'rprotocol',
    logLevel: 'silent',
    barPeriodSec: 60,
    historyHours: 0.1,
    uiPushHz: 20,
    topBookLevels: 2,
    maxBars: 5000,
  };
  const instance: AppInstance = createApp({ config, provider, logger: silent });
  let browserWs: WebSocket | undefined;

  t.after(async () => {
    try {
      browserWs?.terminate();
    } catch {
      // ignore
    }
    await instance.stop();
    await server.close();
  });

  await instance.start();
  const port = (instance.httpServer.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  // Wait for market service to finish history + reach live (provider status can
  // flip live just before MarketService emits the history bars).
  let health: any;
  let initialSnapshot: any = null;
  const pollDeadline = Date.now() + 3000;
  while (Date.now() < pollDeadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      health = await response.json();
      const snap = await (await fetch(`${base}/api/snapshot`)).json();
      if (health.state === 'live' && Array.isArray(snap.bars) && snap.bars.length === 2) {
        initialSnapshot = snap;
        break;
      }
    } catch {
      // server may still be binding
    }
    await sleep(20);
  }
  assert.equal(health?.state, 'live');
  assert.equal(initialSnapshot?.bars.length, 2);
  assert.equal(health.provider, 'rprotocol');
  assert.equal(health.instrument.symbol, 'ESH7');
  assert.equal(health.status.historyAvailable, true);

  // Static files are served locally without a CDN requirement.
  const indexHtml = await fetch(`${base}/`);
  assert.equal(indexHtml.status, 200);
  const html = await indexHtml.text();
  assert.match(html, /Rithmic Live Chart/);
  assert.match(html, /\/vendor\/lightweight-charts\.standalone\.production\.js/);
  assert.equal(html.includes('unpkg.com'), false);
  const vendor = await fetch(`${base}/vendor/lightweight-charts.standalone.production.js`);
  assert.equal(vendor.status, 200);
  const appJs = await fetch(`${base}/app.js`);
  assert.equal(appJs.status, 200);
  const coreJs = await fetch(`${base}/chart-core.js`);
  assert.equal(coreJs.status, 200);
  assert.equal((await coreJs.text()).includes('test-pass'), false);
  const axisLabelsJs = await fetch(`${base}/axis-labels.js`);
  assert.equal(axisLabelsJs.status, 200);
  assert.match(await axisLabelsJs.text(), /createPriceAxisLabelPrimitive/);

  // REST snapshot/book/config/health must never leak credentials.
  const snapshotResponse = await fetch(`${base}/api/snapshot`);
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshot.bars.length, 2);
  assert.deepEqual(snapshot.bars.map((b: any) => b.time), [minuteStart - 120, minuteStart - 60]);
  assert.equal(snapshot.bars[0].status, 'official');
  assert.equal(snapshot.lastTrade.price, 7002);
  assert.equal(snapshot.lastTrade.isSnapshot, true);
  assert.equal(snapshot.quote.bid.price, 7002);
  assert.equal(snapshot.quote.ask.price, 7002.25);
  assert.equal(snapshot.book.bids.length, 2);
  assert.equal(snapshot.instrument.tickSize, 0.25);
  assert.equal(snapshot.barPeriod, 60);

  const bookResponse = await fetch(`${base}/api/book?depth=1`);
  const bookJson = await bookResponse.json();
  assert.equal(bookJson.book.bids.length, 1);
  assert.equal(bookJson.book.asks.length, 1);
  assert.equal(bookJson.book.bids[0].price, 7002);
  assert.equal(bookJson.book.asks[0].price, 7002.25);

  const configResponse = await fetch(`${base}/api/config`);
  const publicConfig = await configResponse.json();
  assert.deepEqual(publicConfig, { provider: 'rprotocol', barPeriodSec: 60, pushHz: 20, symbol: 'ESH7', exchange: 'CME' });

  const restText = JSON.stringify({
    health,
    snapshot,
    bookJson,
    publicConfig,
  });
  assert.equal(restText.includes('test-pass'), false);
  assert.equal(restText.includes('test-user'), false);

  // Browser WebSocket gets an immediate full snapshot.
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  browserWs = new WebSocket(wsUrl);
  const wsMessages: any[] = [];
  browserWs.on('message', (data) => {
    try {
      wsMessages.push(JSON.parse(String(data)));
    } catch {
      // ignore
    }
  });
  await new Promise<void>((resolve, reject) => {
    browserWs?.once('open', () => resolve());
    browserWs?.once('error', reject);
  });
  const waitWs = (predicate: (message: any) => boolean, label: string, timeoutMs = 1500) =>
    new Promise<any>((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const found = wsMessages.find(predicate);
        if (found) {
          clearInterval(timer);
          resolve(found);
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          reject(new Error(`Timed out waiting for WS ${label}`));
        }
      }, 10);
    });

  const initial = await waitWs((m) => m.type === 'snapshot', 'initial snapshot');
  assert.equal(initial.snapshot.bars.length, 2);
  assert.equal(initial.snapshot.instrument.symbol, 'ESH7');
  assert.equal(initial.snapshot.status.state, 'live');
  assert.equal(initial.snapshot.book.bids.length, 2, 'snapshot uses configured topBookLevels');
  assert.equal(Number.isInteger(initial.snapshot.seq), true);

  // Ping/pong.
  browserWs.send(JSON.stringify({ type: 'ping' }));
  const pong = await waitWs((m) => m.type === 'pong', 'pong');
  assert.equal(typeof pong.serverTime, 'number');

  // Live trade builds the current live bar and updates state.
  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 2 | 4 | 8,
    trade_price: 7002.5,
    trade_size_64: 3,
    aggressor: 1,
    net_change: 6,
    percent_change: 0.09,
    volume: 1503,
    ssboe: minuteStart,
    usecs: 500_000,
  });
  const liveState = await waitWs(
    (m) => m.type === 'state' && m.state.lastTrade?.price === 7002.5 && m.state.lastTrade?.isSnapshot !== true,
    'live state',
  );
  assert.equal(liveState.state.instrument.symbol, 'ESH7');
  assert.equal(liveState.state.quote.bid.price, 7002);
  assert.equal(liveState.state.book.bids.length, 2);
  const liveBarMessage = await waitWs(
    (m) => m.type === 'bars' && m.bars.some((b: any) => b.time === minuteStart && b.volume === 3),
    'live bar upsert',
  );
  const liveBar = liveBarMessage.bars.find((b: any) => b.time === minuteStart);
  assert.equal(liveBar.open, 7002.5);
  assert.equal(liveBar.high, 7002.5);
  assert.equal(liveBar.low, 7002.5);
  assert.equal(liveBar.close, 7002.5);
  assert.equal(liveBar.status, 'live');
  assert.equal(liveBar.source, 'ticks');

  // Official TimeBar for the current minute replaces the tick-aggregated bar.
  server.pushHistory('TimeBar', {
    symbol: 'ESH7',
    exchange: 'CME',
    type: 2,
    period: '1',
    marker: minuteStart + 60,
    num_trades: 20,
    volume: 500,
    bid_volume: 200,
    ask_volume: 300,
    open_price: 7001,
    high_price: 7010,
    low_price: 7000,
    close_price: 7005,
  });
  const officialBarMessage = await waitWs(
    (m) => m.type === 'bars' && m.bars.some((b: any) => b.time === minuteStart && b.volume === 500 && b.status === 'official'),
    'official bar override',
  );
  const officialBar = officialBarMessage.bars.find((b: any) => b.time === minuteStart);
  assert.equal(officialBar.close, 7005);
  assert.equal(officialBar.source, 'rithmic-live');
  assert.equal(officialBar.trades, 20);
  assert.equal(officialBar.buyVolume, 300);
  assert.equal(officialBar.sellVolume, 200);

  // A later tick in the finalized bucket updates last trade state but must not add bar volume.
  const stateCountBefore = wsMessages.filter((m) => m.type === 'state').length;
  server.pushTicker('LastTrade', {
    symbol: 'ESH7',
    exchange: 'CME',
    presence_bits: 1 | 8,
    trade_price: 7099,
    trade_size_64: 50,
    aggressor: 1,
    volume: 1553,
    ssboe: minuteStart,
    usecs: 1_100_000,
  });
  await waitWs(
    (m) => m.type === 'state' && m.state.lastTrade?.price === 7099,
    'late tick state',
  );
  await sleep(120);
  const barUpdatesForMinute = wsMessages
    .filter((m) => m.type === 'bars')
    .flatMap((m) => m.bars)
    .filter((b: any) => b.time === minuteStart);
  const lastBar = barUpdatesForMinute[barUpdatesForMinute.length - 1];
  assert.equal(lastBar.volume, 500, 'official bar volume must not be incremented by late ticks');
  assert.equal(lastBar.close, 7005);
  assert.equal(lastBar.status, 'official');
  assert.ok(wsMessages.filter((m) => m.type === 'state').length > stateCountBefore);
  const finalState = [...wsMessages].reverse().find((m) => m.type === 'state');
  assert.equal(finalState.state.lastTrade.price, 7099);
  assert.equal(finalState.state.lastTrade.cumulativeVolume, 1553);
  assert.equal(finalState.state.status.state, 'live');

  // Monotonic sequence numbers across streamed WS events.
  const seqs = wsMessages.filter((m) => Number.isInteger(m.seq)).map((m) => m.seq);
  for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] > seqs[i - 1], `seq ${seqs[i]} > ${seqs[i - 1]}`);

  browserWs.close();
});
