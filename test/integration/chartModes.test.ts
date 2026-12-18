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

  // Rotation footprint REST (lazy tick replay).
  const fpRes = await fetch(`http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=4&source=rotation`);
  assert.equal(fpRes.status, 200);
  const fpBody = (await fpRes.json()) as any;
  assert.equal(fpBody.rotationTicks, 4);
  assert.equal(fpBody.source, 'rotation');
  assert.equal(fpBody.status.state, 'ready');
  assert.equal(fpBody.bars.length, 1);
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
  ws.send(JSON.stringify({ type: 'footprint-subscribe', rotationTicks: 4, source: 'rotation' }));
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
  assert.equal(fpMsg.source, 'rotation');
  assert.equal(fpMsg.bars.length, 2);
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
  const fpRes2 = await fetch(`http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=4&source=rotation`);
  const fpBody2 = (await fpRes2.json()) as any;
  assert.equal(provider.tapeRequests.length, 1);
  assert.equal(fpBody2.bars.length, 2);
  assert.equal(fpBody2.bars[1].open, 6999.75);

  // Changing rotationTicks rebuilds from the cached tape.
  const fpResN2 = await fetch(`http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=1&source=rotation`);
  const fpBodyN2 = (await fpResN2.json()) as any;
  assert.equal(provider.tapeRequests.length, 1);
  assert.equal(fpBodyN2.bars[0].rotationTicks, 1);
  assert.ok(fpBodyN2.bars.length >= 2);
  // Rithmic source uses the tick tape's bid/ask columns.
  const fpRithmic = (await (
    await fetch(`http://127.0.0.1:${port}/api/footprint-bars?rotationTicks=4&source=rithmic`)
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
