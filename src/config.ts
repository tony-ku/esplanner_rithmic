import fs from 'node:fs';
import path from 'node:path';
import { isLogLevel, type LogLevel } from './logging.js';
import { findProjectRoot, resolveProjectPath } from './paths.js';

export interface RProtocolConfig {
  wsUrl: string;
  caFile?: string;
  systemName: string;
  user: string;
  password: string;
  appName: string;
  appVersion: string;
  symbolMode: 'explicit' | 'front-month';
  symbol: string;
  exchange: string;
  fallbackTickSize?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  historyWaitMs?: number;
}

export interface PluginConfig {
  httpUrl: string;
  wsUrl: string;
  token: string;
  symbol: string;
  exchange: string;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

export interface AppConfig {
  host: string;
  port: number;
  provider: 'rprotocol' | 'plugin';
  logLevel: LogLevel;
  barPeriodSec: number;
  historyHours: number;
  uiPushHz: number;
  topBookLevels: number;
  maxBars: number;
  /** Enable Rithmic Depth-by-Order (MBO) when the account is entitled. */
  mboEnabled?: boolean;
  /** Persist compact heatmap buckets under data/heatmap (default true in loadConfig). */
  heatmapPersist?: boolean;
  heatmapDir?: string;
  heatmapRetentionHours?: number;
  heatmapMaxBytes?: number;
  rprotocol?: RProtocolConfig;
  plugin?: PluginConfig;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${key} (see .env.example)`);
  return value;
}

function parseInteger(value: string | undefined, key: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max} (received ${JSON.stringify(value)})`);
  }
  return parsed;
}

function parseNumber(value: string | undefined, key: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`${key} must be a number between ${min} and ${max} (received ${JSON.stringify(value)})`);
  }
  return parsed;
}

function optionalPositiveNumber(value: string | undefined, key: string): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${key} must be a positive number`);
  return parsed;
}

function validBarPeriod(period: number): boolean {
  return Number.isInteger(period) && period > 0 && (period < 60 ? 60 % period === 0 : period % 60 === 0);
}

function resolveCaFile(env: NodeJS.ProcessEnv): string | undefined {
  const configured = env.RITHMIC_CA_FILE?.trim();
  if (configured) return resolveProjectPath(configured);
  const defaultPath = path.join(findProjectRoot(), 'certs', 'rithmic_ssl_cert_auth_params');
  return fs.existsSync(defaultPath) ? defaultPath : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const host = env.HOST?.trim() || '127.0.0.1';
  const port = parseInteger(env.PORT, 'PORT', 3000, 1, 65535);
  const providerRaw = env.DATA_PROVIDER?.trim().toLowerCase() || 'rprotocol';
  if (providerRaw !== 'rprotocol' && providerRaw !== 'plugin') {
    throw new Error(`DATA_PROVIDER must be "rprotocol" or "plugin" (received ${JSON.stringify(providerRaw)})`);
  }
  const provider = providerRaw;
  const logValue = env.LOG_LEVEL?.trim().toLowerCase();
  const logLevel: LogLevel = isLogLevel(logValue) ? logValue : 'info';

  const barPeriodSec = parseInteger(env.BAR_PERIOD, 'BAR_PERIOD', 60, 1, 3600);
  if (!validBarPeriod(barPeriodSec)) {
    throw new Error(`BAR_PERIOD must divide 60 (seconds) or be a multiple of 60 (received ${barPeriodSec})`);
  }
  const historyHours = parseNumber(env.HISTORY_HOURS, 'HISTORY_HOURS', 48, 0.1, 24 * 30);
  const uiPushHz = parseInteger(env.UI_PUSH_HZ, 'UI_PUSH_HZ', 10, 1, 30);
  const topBookLevels = parseInteger(env.TOP_BOOK_LEVELS, 'TOP_BOOK_LEVELS', 10, 1, 100);
  const defaultMaxBars = Math.max(5000, Math.ceil((historyHours * 3600) / barPeriodSec) * 3);
  const maxBars = parseInteger(env.MAX_BARS, 'MAX_BARS', defaultMaxBars, 100, 200000);
  const mboRaw = env.MBO_ENABLED?.trim().toLowerCase();
  let mboEnabled = true;
  if (mboRaw === 'false' || mboRaw === '0' || mboRaw === 'no' || mboRaw === 'off') mboEnabled = false;
  else if (mboRaw && mboRaw !== 'true' && mboRaw !== '1' && mboRaw !== 'yes' && mboRaw !== 'on') {
    throw new Error(`MBO_ENABLED must be true or false (received ${JSON.stringify(env.MBO_ENABLED)})`);
  }

  const heatmapPersistRaw = env.HEATMAP_PERSIST?.trim().toLowerCase();
  let heatmapPersist = true;
  if (heatmapPersistRaw === 'false' || heatmapPersistRaw === '0' || heatmapPersistRaw === 'no' || heatmapPersistRaw === 'off') {
    heatmapPersist = false;
  } else if (
    heatmapPersistRaw &&
    heatmapPersistRaw !== 'true' &&
    heatmapPersistRaw !== '1' &&
    heatmapPersistRaw !== 'yes' &&
    heatmapPersistRaw !== 'on'
  ) {
    throw new Error(`HEATMAP_PERSIST must be true or false (received ${JSON.stringify(env.HEATMAP_PERSIST)})`);
  }
  const heatmapDir = resolveProjectPath(env.HEATMAP_DIR?.trim() || path.join('data', 'heatmap'));
  const heatmapRetentionHours = parseNumber(env.HEATMAP_RETENTION_HOURS, 'HEATMAP_RETENTION_HOURS', 48, 1, 24 * 30);
  const heatmapMaxBytes = parseInteger(env.HEATMAP_MAX_BYTES, 'HEATMAP_MAX_BYTES', 1024 * 1024 * 1024, 1024 * 1024, 1024 * 1024 * 1024 * 1024);

  const config: AppConfig = {
    host,
    port,
    provider,
    logLevel,
    barPeriodSec,
    historyHours,
    uiPushHz,
    topBookLevels,
    maxBars,
    mboEnabled,
    heatmapPersist,
    heatmapDir,
    heatmapRetentionHours,
    heatmapMaxBytes,
  };

  if (provider === 'rprotocol') {
    const symbolModeRaw = env.RITHMIC_SYMBOL_MODE?.trim().toLowerCase() || 'explicit';
    if (symbolModeRaw !== 'explicit' && symbolModeRaw !== 'front-month') {
      throw new Error('RITHMIC_SYMBOL_MODE must be "explicit" or "front-month"');
    }
    const wsUrl = required(env, 'RITHMIC_WS_URL');
    if (!/^wss?:\/\//i.test(wsUrl)) {
      throw new Error('RITHMIC_WS_URL must start with wss:// (or ws:// for local testing)');
    }
    config.rprotocol = {
      wsUrl,
      caFile: resolveCaFile(env),
      systemName: required(env, 'RITHMIC_SYSTEM'),
      user: required(env, 'RITHMIC_USER'),
      password: required(env, 'RITHMIC_PASSWORD'),
      appName: env.RITHMIC_APP_NAME?.trim() || 'rithmic-live-chart',
      appVersion: env.RITHMIC_APP_VERSION?.trim() || '0.1.0',
      symbolMode: symbolModeRaw,
      symbol: required(env, 'RITHMIC_SYMBOL').toUpperCase(),
      exchange: required(env, 'RITHMIC_EXCHANGE').toUpperCase(),
      fallbackTickSize: optionalPositiveNumber(env.RITHMIC_TICK_SIZE, 'RITHMIC_TICK_SIZE'),
      reconnectBaseMs: parseInteger(env.RITHMIC_RECONNECT_BASE_MS, 'RITHMIC_RECONNECT_BASE_MS', 1000, 25, 60000),
      reconnectMaxMs: parseInteger(env.RITHMIC_RECONNECT_MAX_MS, 'RITHMIC_RECONNECT_MAX_MS', 30000, 25, 300000),
      historyWaitMs: parseInteger(env.RITHMIC_HISTORY_WAIT_MS, 'RITHMIC_HISTORY_WAIT_MS', 8000, 1, 60000),
    };
    if ((config.rprotocol.reconnectMaxMs ?? 0) < (config.rprotocol.reconnectBaseMs ?? 0)) {
      throw new Error('RITHMIC_RECONNECT_MAX_MS must be >= RITHMIC_RECONNECT_BASE_MS');
    }
  } else {
    const httpUrl = required(env, 'PLUGIN_BRIDGE_HTTP_URL');
    const wsUrl = required(env, 'PLUGIN_BRIDGE_WS_URL');
    if (!/^https?:\/\//i.test(httpUrl)) throw new Error('PLUGIN_BRIDGE_HTTP_URL must start with http:// or https://');
    if (!/^wss?:\/\//i.test(wsUrl)) throw new Error('PLUGIN_BRIDGE_WS_URL must start with ws:// or wss://');
    const symbol = (env.PLUGIN_SYMBOL?.trim() || env.RITHMIC_SYMBOL?.trim() || '').toUpperCase();
    const exchange = (env.PLUGIN_EXCHANGE?.trim() || env.RITHMIC_EXCHANGE?.trim() || '').toUpperCase();
    if (!symbol) throw new Error('Missing required environment variable PLUGIN_SYMBOL');
    if (!exchange) throw new Error('Missing required environment variable PLUGIN_EXCHANGE');
    config.plugin = {
      httpUrl,
      wsUrl,
      token: required(env, 'PLUGIN_BRIDGE_TOKEN'),
      symbol,
      exchange,
      reconnectBaseMs: parseInteger(env.PLUGIN_RECONNECT_BASE_MS, 'PLUGIN_RECONNECT_BASE_MS', 1000, 25, 60000),
      reconnectMaxMs: parseInteger(env.PLUGIN_RECONNECT_MAX_MS, 'PLUGIN_RECONNECT_MAX_MS', 30000, 25, 300000),
    };
  }

  return config;
}
