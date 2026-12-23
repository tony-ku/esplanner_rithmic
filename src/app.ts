import http from 'node:http';
import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer } from 'ws';
import type { AppConfig } from './config.js';
import { MarketState } from './domain/marketState.js';
import { createLogger, type Logger } from './logging.js';
import { readConditionalProbabilitiesReport } from './conditionalProbabilities.js';
import { MarketService } from './market/marketService.js';
import { UiHub } from './market/uiHub.js';
import { findProjectRoot } from './paths.js';
import type { MarketDataProvider } from './providers/provider.js';
import { PluginBridgeProvider } from './providers/plugin/pluginBridgeProvider.js';
import { RProtocolProvider } from './providers/rprotocol/rprotocolProvider.js';

export interface CreateAppOptions {
  config: AppConfig;
  logger?: Logger;
  provider?: MarketDataProvider;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Test/local override; defaults to docs/conditional_probabilities.md. */
  conditionalProbabilitiesFile?: string;
}

export interface AppInstance {
  app: Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  state: MarketState;
  service: MarketService;
  uiHub: UiHub;
  logger: Logger;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createProvider(config: AppConfig, logger: Logger): MarketDataProvider {
  if (config.provider === 'plugin') {
    const plugin = config.plugin;
    if (!plugin) throw new Error('Plugin configuration is missing');
    return new PluginBridgeProvider({
      httpUrl: plugin.httpUrl,
      wsUrl: plugin.wsUrl,
      token: plugin.token,
      symbol: plugin.symbol,
      exchange: plugin.exchange,
      periodSec: config.barPeriodSec,
      logger,
      reconnectBaseMs: plugin.reconnectBaseMs,
      reconnectMaxMs: plugin.reconnectMaxMs,
    });
  }
  const rithmic = config.rprotocol;
  if (!rithmic) throw new Error('R|Protocol configuration is missing');
  return new RProtocolProvider({
    wsUrl: rithmic.wsUrl,
    caFile: rithmic.caFile,
    systemName: rithmic.systemName,
    user: rithmic.user,
    password: rithmic.password,
    appName: rithmic.appName,
    appVersion: rithmic.appVersion,
    symbolMode: rithmic.symbolMode,
    symbol: rithmic.symbol,
    exchange: rithmic.exchange,
    fallbackTickSize: rithmic.fallbackTickSize,
    historyHours: config.historyHours,
    periodSec: config.barPeriodSec,
    logger,
    reconnectBaseMs: rithmic.reconnectBaseMs,
    reconnectMaxMs: rithmic.reconnectMaxMs,
    historyWaitMs: rithmic.historyWaitMs,
    mboEnabled: config.mboEnabled === true,
  });
}

export function createApp(options: CreateAppOptions): AppInstance {
  const config = options.config;
  const logger = options.logger ?? createLogger(config.logLevel, 'app');
  const provider = options.provider ?? createProvider(config, logger);
  const state = new MarketState({
    provider: provider.kind,
    periodSec: config.barPeriodSec,
    maxBars: config.maxBars,
    topBookLevels: config.topBookLevels,
    mboEnabled: config.mboEnabled === true,
    now: options.now,
  });
  const service = new MarketService(provider, state, {
    historyHours: config.historyHours,
    periodSec: config.barPeriodSec,
    logger,
    now: options.now,
    sleep: options.sleep,
    ...(config.heatmapPersist === true
      ? {
          heatmapPersistence: {
            rootDir: config.heatmapDir ?? path.join(findProjectRoot(), 'data', 'heatmap'),
            retentionHours: config.heatmapRetentionHours,
            maxBytes: config.heatmapMaxBytes,
          },
        }
      : {}),
  });
  const uiHub = new UiHub(state, service, {
    pushHz: config.uiPushHz,
    topBookLevels: config.topBookLevels,
    logger,
  });

  const app = express();
  app.disable('x-powered-by');

  const startedAt = Date.now();
  app.get('/api/health', (_req, res) => {
    const status = state.status;
    res.json({
      ok: true,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      provider: provider.kind,
      state: status.state,
      status,
      instrument: state.instrument ?? null,
      mbo: state.getMboStatus(),
      serverTime: Date.now(),
    });
  });

  app.get('/api/mbo', (req, res) => {
    const levelsRaw = typeof req.query.levels === 'string' ? Number(req.query.levels) : 20;
    const levels = Number.isFinite(levelsRaw) ? Math.max(1, Math.min(200, Math.floor(levelsRaw))) : 20;
    const depthRaw = typeof req.query.depthTicks === 'string' ? Number(req.query.depthTicks) : undefined;
    const depthTicks = depthRaw !== undefined && Number.isFinite(depthRaw) && depthRaw > 0 ? depthRaw : undefined;
    const ordersRaw = typeof req.query.orders === 'string' ? Number(req.query.orders) : 12;
    const orders = Number.isFinite(ordersRaw) ? Math.max(1, Math.min(500, Math.floor(ordersRaw))) : 12;
    res.json({
      mbo: state.getMboSnapshot({
        levels,
        orders,
        ...(depthTicks !== undefined ? { depthTicks } : {}),
      }),
      serverTime: Date.now(),
    });
  });

  app.get('/api/snapshot', (_req, res) => {
    res.json(state.getSnapshot(0));
  });

  app.get('/api/book', (req, res) => {
    const depthRaw = typeof req.query.depth === 'string' ? Number(req.query.depth) : config.topBookLevels;
    const depth = Number.isFinite(depthRaw) ? Math.max(1, Math.min(500, Math.floor(depthRaw))) : config.topBookLevels;
    res.json({ book: state.getBookDepth(depth) ?? null, serverTime: Date.now() });
  });

  app.get('/api/value-area', (req, res) => {
    const includeLevels = req.query.levels === '1' || req.query.levels === 'true';
    res.json({
      valueArea: state.getValueArea() ?? null,
      previousValueArea: state.getPreviousValueArea() ?? null,
      ...(includeLevels ? { levels: state.getValueAreaLevels() } : {}),
      serverTime: Date.now(),
    });
  });

  app.get('/api/conditional-probabilities', (_req, res) => {
    const result = readConditionalProbabilitiesReport(options.conditionalProbabilitiesFile);
    res.json({
      available: result.available,
      source: result.source,
      ...(result.report ? { report: result.report } : {}),
      rthStudy: state.getRthStudy() ?? null,
      serverTime: Date.now(),
    });
  });

  app.get('/api/footprint-minutes', (req, res) => {
    const fromSecRaw = typeof req.query.fromSec === 'string' ? Number(req.query.fromSec) : 0;
    const toSecRaw = typeof req.query.toSec === 'string' ? Number(req.query.toSec) : Number.POSITIVE_INFINITY;
    const fromSec = Number.isFinite(fromSecRaw) && fromSecRaw > 0 ? Math.floor(fromSecRaw) : 0;
    const toSec = Number.isFinite(toSecRaw) && toSecRaw > 0 ? Math.floor(toSecRaw) : Number.POSITIVE_INFINITY;
    res.json({ minutes: state.getFootprintMinutes(fromSec, toSec), serverTime: Date.now() });
  });

  app.get('/api/footprint-bars', async (req, res) => {
    const rotationTicksRaw = typeof req.query.rotationTicks === 'string' ? Number(req.query.rotationTicks) : 4;
    const rotationTicks = Number.isFinite(rotationTicksRaw) ? Math.floor(rotationTicksRaw) : 4;
    const sourceRaw = typeof req.query.source === 'string' ? req.query.source.toLowerCase() : 'rotation';
    const source = sourceRaw === 'rithmic' ? 'rithmic' : 'rotation';
    const sessionsRaw = typeof req.query.sessions === 'string' ? Number(req.query.sessions) : 1;
    const sessions = Number.isFinite(sessionsRaw) ? Math.max(1, Math.min(10, Math.floor(sessionsRaw))) : 1;
    const rotationModeRaw = typeof req.query.rotationMode === 'string' ? req.query.rotationMode.toLowerCase() : undefined;
    const minLegTicksRaw = typeof req.query.minLegTicks === 'string' ? Number(req.query.minLegTicks) : undefined;
    const retracePctRaw = typeof req.query.retracePct === 'string' ? Number(req.query.retracePct) : undefined;
    const formation = {
      rotationMode: rotationModeRaw === 'fast' ? 'fast' : rotationModeRaw === 'confirmed' ? 'confirmed' : undefined,
      minLegTicks: Number.isFinite(minLegTicksRaw) ? minLegTicksRaw : undefined,
      retracePct: Number.isFinite(retracePctRaw) ? retracePctRaw : undefined,
    };
    try {
      const result = await service.getFootprintBars(rotationTicks, source, sessions, formation);
      res.json({ ...result, serverTime: Date.now() });
    } catch (error) {
      if (error instanceof Error && /rotationTicks/.test(error.message)) {
        res.status(400).json({ error: error.message });
        return;
      }
      logger.warn('Footprint bars request failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ error: error instanceof Error ? error.message : 'footprint bars unavailable' });
    }
  });

  app.get('/api/heatmap', (req, res) => {
    const fromRaw = typeof req.query.fromMs === 'string' ? Number(req.query.fromMs) : undefined;
    const toRaw = typeof req.query.toMs === 'string' ? Number(req.query.toMs) : undefined;
    const beforeRaw = typeof req.query.beforeMs === 'string' ? Number(req.query.beforeMs) : undefined;
    const historyRaw = typeof req.query.historyMs === 'string' ? Number(req.query.historyMs) : undefined;
    const limitRaw = typeof req.query.limitMs === 'string' ? Number(req.query.limitMs) : undefined;
    const targetRaw = typeof req.query.targetMs === 'string' ? Number(req.query.targetMs) : undefined;
    try {
      if (fromRaw !== undefined && toRaw !== undefined && Number.isFinite(fromRaw) && Number.isFinite(toRaw)) {
        res.json(service.getHeatmapRange(fromRaw, toRaw, targetRaw ?? 1000));
        return;
      }
      if (beforeRaw !== undefined && Number.isFinite(beforeRaw)) {
        res.json(service.getHeatmapHistory(beforeRaw, limitRaw ?? historyRaw ?? 15 * 60 * 1000, targetRaw ?? 1000));
        return;
      }
      res.json(service.getHeatmapSnapshot(historyRaw ?? 15 * 60 * 1000));
    } catch (error) {
      logger.warn('Heatmap history request failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json({ error: error instanceof Error ? error.message : 'heatmap unavailable' });
    }
  });

  app.get('/api/mbo-activity', (req, res) => {
    const fromRaw = typeof req.query.fromSec === 'string' ? Number(req.query.fromSec) : 0;
    const toRaw = typeof req.query.toSec === 'string' ? Number(req.query.toSec) : Number.POSITIVE_INFINITY;
    const fromSec = Number.isFinite(fromRaw) && fromRaw > 0 ? Math.floor(fromRaw) : 0;
    const toSec = Number.isFinite(toRaw) && toRaw > 0 ? Math.floor(toRaw) : Number.POSITIVE_INFINITY;
    res.json({
      buckets: state.getMboActivityBuckets(fromSec, toSec),
      mbo: state.getMboStatus(),
      serverTime: Date.now(),
    });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      provider: provider.kind,
      barPeriodSec: config.barPeriodSec,
      pushHz: config.uiPushHz,
      symbol: state.instrument?.symbol ?? null,
      exchange: state.instrument?.exchange ?? null,
    });
  });

  app.use(
    express.static(path.join(findProjectRoot(), 'public'), {
      etag: true,
      maxAge: 0,
      fallthrough: true,
    }),
  );

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    logger.warn('HTTP request failed', { error: error instanceof Error ? error.message : String(error) });
    if (!res.headersSent) res.status(500).json({ error: 'internal error' });
  });

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    perMessageDeflate: false,
    maxPayload: 64 * 1024,
  });
  uiHub.attach(wss);

  let serviceStart: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;

  return {
    app,
    httpServer,
    wss,
    state,
    service,
    uiHub,
    logger,
    start(): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          httpServer.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          httpServer.off('error', onError);
          logger.info(`Rithmic Live Chart listening at http://${config.host}:${config.port}`, {
            provider: provider.kind,
            barPeriodSec: config.barPeriodSec,
            historyHours: config.historyHours,
          });
          // Start market data after HTTP is available so the UI can show connecting/error states.
          if (!serviceStart) {
            serviceStart = service.start().catch((error: unknown) => {
              logger.error('Market service failed to start', {
                error: error instanceof Error ? error.message : String(error),
              });
            });
          }
          resolve();
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(config.port, config.host);
      });
    },
    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        uiHub.close();
        try {
          wss.close();
        } catch {
          // ignore
        }
        try {
          await service.stop();
        } catch (error) {
          logger.debug('Market service stop failed', { error: error instanceof Error ? error.message : String(error) });
        }
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, 1500);
          timer.unref?.();
          try {
            httpServer.close(() => done());
          } catch {
            done();
          }
          httpServer.closeAllConnections?.();
        });
      })();
      return stopPromise;
    },
  };
}
