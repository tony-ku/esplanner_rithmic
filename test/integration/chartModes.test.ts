import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config.js';
import { createLogger } from '../../src/logging.js';
import { ProviderEventBus } from '../../src/providers/provider.js';
import type {
  FootprintTicksRequest,
  FootprintTicksResult,
  HistoryRequest,
  HistoryResult,
  MarketDataProvider,
  ProviderListener,
  ProviderSnapshot,
  ProviderStatus,
  VolumeProfileRequest,
  VolumeProfileSlice,
} from '../../src/providers/provider.js';
import type { FootprintTick, Instrument, Trade } from '../../src/domain/types.js';

const silent = createLogger('silent');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('full app: rotation footprint bars (REST/WS, cached tape) and canonical TPO minutes (REST/WS)', async (t) => {
  // Wednesday 2026-12-16 10:05:00 CT (16:05 UTC) -> active RTH session.
  const nowMs = Date.UTC(2026, 11, 16, 16, 5, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const cutoffSec = nowSec;
  const currentMinuteStart = Math.floor((nowSec - 60) / 60) * 60;
  const instrument: Instrument = {
    symbol: 'ESH7',
    exchange: 'CME',
    displaySymbol: 'ESH7',
    tickSize: 0.25,
    pricePrecision: 2,
    source: 'rprotocol',
  };
  const tickTimes = [120_000, 119_000, 118_000, 117_000, 116_000].map((delta) => nowMs - delta);
  const tapeTicks: FootprintTick[] = [
    { timeMs: tickTimes[0], price: 7000, size: 2, bidVolume: 0, askVolume: 2 },
    { timeMs: tickTimes[1], price: 7000.25, size: 2, bidVolume: 0, askVolume: 2 },
    { timeMs: tickTimes[2], price: 7000.5, size: 2, bidVolume: 0, askVolume: 2 },
    { timeMs: tickTimes[3], price: 7000.25, size: 2, bidVolume: 2, askVolume: 0 },
    { timeMs: tickTimes[4], price: 7000.75, size: 2, bidVolume: 0, askVolume: 2 },
  ];

  class MockProvider implements MarketDataProvider {
    readonly kind = 'rprotocol' as const;
    private readonly bus = new ProviderEventBus();
    tapeRequests: FootprintTicksRequest[] = [];
    async start(): Promise<Instrument> {
      return instrument;
    }
    async stop(): Promise<void> {}
    async loadHistory(_request: HistoryRequest): Promise<HistoryResult> {
      return { bars: [], complete: true, pages: 0 };
    }
    async loadVolumeProfile(request: VolumeProfileRequest): Promise<VolumeProfileSlice> {
      // Only the active RTH seed request gets a canonical bucket.
      if (request.toSec < nowSec - 5) {
        return {
          symbol: request.symbol,
          exchange: request.exchange,
          fromSec: request.fromSec,
          toSec: request.toSec,
          levels: [],
          buckets: [],
          complete: true,
          source: 'rithmic-profile',
          pages: 1,
        };
      }
      return {
        symbol: request.symbol,
        exchange: request.exchange,
        fromSec: request.fromSec,
        toSec: request.toSec,
        levels: [
          { price: 7000, volume: 10 },
          { price: 7000.5, volume: 4 },
        ],
        buckets: [
          {
            timeSec: currentMinuteStart,
            levels: [
              { price: 7000, volume: 10 },
              { price: 7000.5, volume: 4 },
            ],
            cells: [
              { price: 7000, bidVolume: 5, askVolume: 5, neutralVolume: 0, trades: 2 },
              { price: 7000.5, bidVolume: 1, askVolume: 3, neutralVolume: 0, trades: 2 },
            ],
            open: 7000,
            high: 7000.5,
            low: 7000,
            close: 7000.5,
            volume: 14,
            trades: 4,
          },
        ],
        complete: true,
        source: 'rithmic-profile',
        pages: 1,
      };
    }
    async loadFootprintTicks(request: FootprintTicksRequest): Promise<FootprintTicksResult> {
      this.tapeRequests.push(request);
      return { ticks: tapeTicks, complete: true, pages: 1 };
    }
    on(listener: ProviderListener): () => void {
      return this.bus.on(listener);
    }
    getStatus(): ProviderStatus {
      return { provider: 'rprotocol', state: 'live', plants: {} };
    }
    getSnapshot(): ProviderSnapshot {
      return {};
    }
    emitTrade(trade: Trade): void {
      this.bus.emit({ type: 'trade', trade });
    }
  }

  const provider = new MockProvider();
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
    logger: silent,
    now: () => nowMs,
    sleep: async () => undefined,
    conditionalProbabilitiesFile: 'definitely-missing-conditional-probabilities.md',
  });
  let ws: WebSocket | undefined;
  t.after(async () => {
    try {
      ws?.terminate();
    } catch {
      // ignore
    }
    await instance.stop();
  });
  await instance.start();
  const port = (instance.httpServer.address() as AddressInfo).port;

  const missingProbabilities = (await (
    await fetch(`http://127.0.0.1:${port}/api/conditional-probabilities`)
  ).json()) as any;
  assert.equal(missingProbabilities.available, false);
  assert.equal(missingProbabilities.report, undefined);
  assert.equal(missingProbabilities.rthStudy.phase, 'live');

  // Wait for market service profile seed to complete.
  const deadline = Date.now() + 3000;
  let minutesBody: any = null;
  while (Date.now() < deadline) {
    const res = await fetch(`http://127.0.0.1:${port}/api/footprint-minutes`);
    minutesBody = await res.json();
    if (minutesBody.minutes?.length > 0) break;
    await sleep(15);
  }
  assert.ok(minutesBody.minutes.length >= 1);
  const seededMinute = minutesBody.minutes.find((m: any) => m.time === currentMinuteStart);
  assert.ok(seededMinute);
  assert.equal(seededMinute.sessionKey, 'rth:2026-12-16');
  assert.equal(seededMinute.sessionKind, 'rth');
  assert.equal(seededMinute.open, 7000);
  assert.equal(seededMinute.high, 7000.5);
  assert.equal(seededMinute.close, 7000.5);
  assert.deepEqual(
    seededMinute.levels.map((c: any) => [c.price, c.bidVolume, c.askVolume]),
    [
      [7000, 5, 5],
      [7000.5, 1, 3],
    ],
  );

  // Default REST request uses confirmed pivot-anchored swing bars.
  const fpDefaultRes = await fetch(`http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=4&source=rotation`);
  assert.equal(fpDefaultRes.status, 200);
  const fpDefault = (await fpDefaultRes.json()) as any;
  assert.equal(fpDefault.rotationMode, 'confirmed');
  assert.equal(fpDefault.minLegTicks, 8);
  assert.equal(fpDefault.retracePct, 33);
  assert.equal(fpDefault.source, 'rotation');
  assert.equal(fpDefault.status.state, 'ready');
  assert.equal(fpDefault.status.rotationMode, 'confirmed');
  assert.equal(fpDefault.bars.length, 1);
  assert.equal(fpDefault.bars[0].rotationMode, 'confirmed');
  assert.equal(fpDefault.bars[0].minLegTicks, 8);
  assert.equal(fpDefault.bars[0].retracePct, 33);
  assert.equal(fpDefault.bars[0].direction, 'up');
  assert.equal(fpDefault.bars[0].high, 7000.75);
  assert.equal(fpDefault.bars[0].inProgress, true);
  assert.equal(provider.tapeRequests.length, 1);

  // Rotation footprint REST (lazy tick replay) with legacy fast rotation.
  const fpRes = await fetch(
    `http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=4&rotationMode=fast&source=rotation`,
  );
  assert.equal(fpRes.status, 200);
  const fpBody = (await fpRes.json()) as any;
  assert.equal(fpBody.rotationTicks, 4);
  assert.equal(fpBody.rotationMode, 'fast');
  assert.equal(fpBody.source, 'rotation');
  assert.equal(fpBody.status.state, 'ready');
  assert.equal(fpBody.bars.length, 1);
  assert.equal(fpBody.bars[0].rotationMode, 'fast');
  const bar1 = fpBody.bars[0];
  assert.equal(bar1.direction, 'up');
  assert.equal(bar1.open, 7000);
  assert.equal(bar1.high, 7000.75);
  assert.equal(bar1.close, 7000.75);
  assert.equal(bar1.volume, 10);
  assert.equal(bar1.askVolume, 6);
  assert.equal(bar1.bidVolume, 2);
  assert.equal(bar1.neutralVolume, 2);
  assert.equal(bar1.startTimeMs, tickTimes[0]);
  assert.equal(bar1.endTimeMs, tickTimes[4]);
  assert.equal(bar1.inProgress, true);
  assert.equal(provider.tapeRequests.length, 1);

  // Subscription + live trade rolls the bar and broadcasts only to the matching subscriber.
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const wsMessages: any[] = [];
  ws.on('message', (data) => wsMessages.push(JSON.parse(String(data))));
  await new Promise<void>((resolve, reject) => {
    ws?.once('open', () => resolve());
    ws?.once('error', reject);
  });
  await sleep(30);
  ws.send(
    JSON.stringify({ type: 'footprint-subscribe', rotationTicks: 4, rotationMode: 'fast', source: 'rotation' }),
  );
  ws.send(JSON.stringify({ type: 'tpo-subscribe' }));
  await sleep(30);
  const liveTimeMs = (cutoffSec + 1) * 1000 + 250;
  // 6 ticks below high 7000.75 -> reversal down bar at 6999.75; aggressor buy but downtick -> bid via rotation.
  provider.emitTrade({
    seq: 1,
    symbol: 'ESH7',
    exchange: 'CME',
    price: 6999.75,
    size: 5,
    aggressor: 'buy',
    eventTimeMs: liveTimeMs,
    gatewayTimeMs: liveTimeMs,
  });
  const wsDeadline = Date.now() + 2000;
  while (Date.now() < wsDeadline) {
    if (wsMessages.some((m) => m.type === 'footprint-bars') && wsMessages.some((m) => m.type === 'minutes')) break;
    await sleep(10);
  }
  const fpMsg = wsMessages.find((m) => m.type === 'footprint-bars');
  assert.ok(fpMsg);
  assert.equal(fpMsg.rotationTicks, 4);
  assert.equal(fpMsg.rotationMode, 'fast');
  assert.equal(fpMsg.source, 'rotation');
  assert.equal(fpMsg.bars.length, 2);
  assert.deepEqual(fpMsg.removedSeqs, []);
  assert.equal(fpMsg.bars[0].seq, 1);
  assert.equal(fpMsg.bars[0].inProgress, false);
  assert.equal(fpMsg.bars[0].close, 7000.75);
  assert.equal(fpMsg.bars[1].seq, 2);
  assert.equal(fpMsg.bars[1].direction, 'down');
  assert.equal(fpMsg.bars[1].open, 6999.75);
  assert.equal(fpMsg.bars[1].bidVolume, 5);
  assert.equal(fpMsg.bars[1].askVolume, 0);

  const minutesMsg = wsMessages.find((m) => m.type === 'minutes');
  assert.ok(minutesMsg);
  const liveMinute = minutesMsg.minutes.find((m: any) => m.time === Math.floor(liveTimeMs / 60_000) * 60);
  assert.ok(liveMinute);
  assert.equal(liveMinute.sessionKey, 'rth:2026-12-16');
  assert.equal(liveMinute.levels[0].price, 6999.75);
  assert.equal(liveMinute.levels[0].askVolume, 5);
  assert.equal(liveMinute.open, 6999.75);

  // Re-reading footprint bars uses the cached tape (no second tick replay) and includes the live bar.
  const fpRes2 = await fetch(
    `http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=4&rotationMode=fast&source=rotation`,
  );
  const fpBody2 = (await fpRes2.json()) as any;
  assert.equal(provider.tapeRequests.length, 1);
  assert.equal(fpBody2.bars.length, 2);
  assert.equal(fpBody2.bars[1].open, 6999.75);

  // Changing rotationTicks rebuilds from the cached tape.
  const fpResN2 = await fetch(
    `http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=1&rotationMode=fast&source=rotation`,
  );
  const fpBodyN2 = (await fpResN2.json()) as any;
  assert.equal(provider.tapeRequests.length, 1);
  assert.equal(fpBodyN2.bars[0].rotationTicks, 1);
  assert.ok(fpBodyN2.bars.length >= 2);
  // Explicit confirmed formation parameters are echoed and cached separately.
  const fpConfirmed = (await (
    await fetch(
      `http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=4&rotationMode=confirmed&minLegTicks=16&retracePct=50&source=rotation`,
    )
  ).json()) as any;
  assert.equal(fpConfirmed.rotationMode, 'confirmed');
  assert.equal(fpConfirmed.minLegTicks, 16);
  assert.equal(fpConfirmed.retracePct, 50);
  assert.equal(provider.tapeRequests.length, 1);
  // Rithmic source uses the tick tape's bid/ask columns.
  const fpRithmic = (await (
    await fetch(
      `http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=4&rotationMode=fast&source=rithmic`,
    )
  ).json()) as any;
  assert.equal(fpRithmic.source, 'rithmic');
  assert.equal(fpRithmic.bars[0].askVolume, 8);
  assert.equal(fpRithmic.bars[0].bidVolume, 2);

  // Invalid rotationTicks is rejected.
  const bad = await fetch(`http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=0`);
  assert.equal(bad.status, 400);

  // Canonical minutes endpoint reflects the live trade (ask volume on buy aggressor).
  const minutesAfter = (await (await fetch(`http://127.0.0.1:${port}/api/footprint-minutes`)).json()) as any;
  const liveMinuteRest = minutesAfter.minutes.find((m: any) => m.time === Math.floor(liveTimeMs / 60_000) * 60);
  assert.ok(liveMinuteRest);
  assert.equal(liveMinuteRest.levels[0].askVolume, 5);
});

test('full app: confirmed swing bars split at the pivot and push failed-pivot removals over WS', async (t) => {
  const nowMs = Date.UTC(2026, 11, 16, 16, 5, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const instrument: Instrument = {
    symbol: 'ESH7',
    exchange: 'CME',
    displaySymbol: 'ESH7',
    tickSize: 0.25,
    pricePrecision: 2,
    source: 'rprotocol',
  };
  const tapeTicks: FootprintTick[] = [];
  const baseTimeMs = nowMs - 120_000;
  const prices: number[] = [];
  for (let k = 0; k <= 12; k += 1) prices.push(7000 + k * 0.25); // 12-tick up leg to 7003
  for (const price of [7002.75, 7002.5, 7002.25, 7002]) prices.push(price); // 4-tick retrace confirms
  prices.forEach((price, index) => {
    tapeTicks.push({
      timeMs: baseTimeMs + index * 1000,
      price,
      size: 1,
      bidVolume: 0,
      askVolume: 1,
    });
  });

  class MockProvider implements MarketDataProvider {
    readonly kind = 'rprotocol' as const;
    private readonly bus = new ProviderEventBus();
    tapeRequests: FootprintTicksRequest[] = [];
    async start(): Promise<Instrument> {
      return instrument;
    }
    async stop(): Promise<void> {}
    async loadHistory(_request: HistoryRequest): Promise<HistoryResult> {
      return { bars: [], complete: true, pages: 0 };
    }
    async loadVolumeProfile(request: VolumeProfileRequest): Promise<VolumeProfileSlice> {
      return {
        symbol: request.symbol,
        exchange: request.exchange,
        fromSec: request.fromSec,
        toSec: request.toSec,
        levels: [],
        buckets: [],
        complete: true,
        source: 'rithmic-profile',
        pages: 1,
      };
    }
    async loadFootprintTicks(request: FootprintTicksRequest): Promise<FootprintTicksResult> {
      this.tapeRequests.push(request);
      return { ticks: tapeTicks, complete: true, pages: 1 };
    }
    on(listener: ProviderListener): () => void {
      return this.bus.on(listener);
    }
    getStatus(): ProviderStatus {
      return { provider: 'rprotocol', state: 'live', plants: {} };
    }
    getSnapshot(): ProviderSnapshot {
      return {};
    }
    emitTrade(trade: Trade): void {
      this.bus.emit({ type: 'trade', trade });
    }
  }

  const provider = new MockProvider();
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
  const instance = createApp({ config, provider, logger: silent, now: () => nowMs, sleep: async () => undefined });
  let ws: WebSocket | undefined;
  t.after(async () => {
    try {
      ws?.terminate();
    } catch {
      // ignore
    }
    await instance.stop();
  });
  await instance.start();
  const port = (instance.httpServer.address() as AddressInfo).port;

  const formationQuery = 'rotationTicks=4&rotationMode=confirmed&minLegTicks=8&retracePct=33&source=rithmic';
  const barsRes = await fetch(`http://127.0.0.1:${port}/api/footprint-bars?${formationQuery}`);
  assert.equal(barsRes.status, 200);
  const barsBody = (await barsRes.json()) as any;
  assert.equal(barsBody.rotationMode, 'confirmed');
  assert.equal(barsBody.minLegTicks, 8);
  assert.equal(barsBody.retracePct, 33);
  assert.equal(barsBody.bars.length, 2);
  const pivotBar = barsBody.bars[0];
  assert.equal(pivotBar.seq, 1);
  assert.equal(pivotBar.direction, 'up');
  assert.equal(pivotBar.high, 7003);
  assert.equal(pivotBar.close, 7003);
  assert.equal(pivotBar.inProgress, false);
  assert.equal(pivotBar.endTimeMs, baseTimeMs + 12_000);
  const downBar = barsBody.bars[1];
  assert.equal(downBar.seq, 2);
  assert.equal(downBar.direction, 'down');
  assert.equal(downBar.open, 7002.75);
  assert.equal(downBar.high, 7002.75);
  assert.equal(downBar.low, 7002);
  assert.equal(downBar.inProgress, true);
  assert.equal(downBar.startTimeMs, baseTimeMs + 13_000);
  assert.equal(provider.tapeRequests.length, 1);

  ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const wsMessages: any[] = [];
  ws.on('message', (data) => wsMessages.push(JSON.parse(String(data))));
  await new Promise<void>((resolve, reject) => {
    ws?.once('open', () => resolve());
    ws?.once('error', reject);
  });
  await sleep(30);
  ws.send(
    JSON.stringify({
      type: 'footprint-subscribe',
      rotationTicks: 4,
      rotationMode: 'confirmed',
      minLegTicks: 8,
      retracePct: 33,
      source: 'rithmic',
    }),
  );
  await sleep(30);

  // The new down leg retraced only 4 ticks (needs 8 to arm); a live print
  // above the 7003 pivot invalidates it and merges the prints into bar 1.
  const liveTimeMs = (nowSec + 1) * 1000 + 250;
  provider.emitTrade({
    seq: 1,
    symbol: 'ESH7',
    exchange: 'CME',
    price: 7003.25,
    size: 3,
    aggressor: 'buy',
    eventTimeMs: liveTimeMs,
    gatewayTimeMs: liveTimeMs,
  });
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (wsMessages.some((m) => m.type === 'footprint-bars')) break;
    await sleep(10);
  }
  const msg = wsMessages.find((m) => m.type === 'footprint-bars');
  assert.ok(msg);
  assert.equal(msg.rotationMode, 'confirmed');
  assert.equal(msg.minLegTicks, 8);
  assert.equal(msg.retracePct, 33);
  assert.deepEqual(msg.removedSeqs, [2]);
  assert.equal(msg.bars.length, 1);
  assert.equal(msg.bars[0].seq, 1);
  assert.equal(msg.bars[0].inProgress, true);
  assert.equal(msg.bars[0].direction, 'up');
  assert.equal(msg.bars[0].high, 7003.25);
  assert.equal(msg.bars[0].close, 7003.25);
  assert.equal(msg.bars[0].askVolume, 20); // 13 tape prints + 4 retrace + live 3 (rithmic source)

  const afterMerge = (await (
    await fetch(`http://127.0.0.1:${port}/api/footprint-bars?${formationQuery}`)
  ).json()) as any;
  assert.equal(afterMerge.bars.length, 1);
  assert.equal(afterMerge.bars[0].seq, 1);
  assert.equal(afterMerge.bars[0].high, 7003.25);
  assert.equal(provider.tapeRequests.length, 1);
});
