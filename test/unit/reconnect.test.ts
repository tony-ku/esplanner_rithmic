import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeBackoff,
  heartbeatSendIntervalMs,
  isConnectionStale,
  livenessThresholdMs,
} from '../../src/providers/reconnect.js';
import { loadConfig } from '../../src/config.js';

test('computeBackoff is exponential, capped, jittered and deterministic with injected random', () => {
  assert.equal(computeBackoff(0, { baseMs: 1000, maxMs: 30000, random: () => 1 }), 1000);
  assert.equal(computeBackoff(1, { baseMs: 1000, maxMs: 30000, random: () => 1 }), 2000);
  assert.equal(computeBackoff(2, { baseMs: 1000, maxMs: 30000, random: () => 1 }), 4000);
  assert.equal(computeBackoff(10, { baseMs: 1000, maxMs: 30000, random: () => 1 }), 30000);
  assert.equal(computeBackoff(0, { baseMs: 1000, maxMs: 30000, random: () => 0 }), 500);
  assert.equal(computeBackoff(-5, { baseMs: 100, maxMs: 100, random: () => 1 }), 100);
  assert.equal(computeBackoff(0, { baseMs: 100, maxMs: 300, random: () => 0 }), 50);
});

test('heartbeat and liveness timing helpers are bounded', () => {
  assert.equal(heartbeatSendIntervalMs(30), 15000);
  assert.equal(heartbeatSendIntervalMs(10), 5000);
  assert.equal(heartbeatSendIntervalMs(0), 15000);
  assert.equal(heartbeatSendIntervalMs(300), 30000);
  assert.equal(livenessThresholdMs(30), 65000);
  assert.equal(livenessThresholdMs(1), 10000);
  assert.equal(isConnectionStale(100_000, 90_000, 65_000), false);
  assert.equal(isConnectionStale(200_000, 90_000, 65_000), true);
  assert.equal(isConnectionStale(1000, 0, 100), true);
  assert.equal(isConnectionStale(Number.NaN, 0, 100), false);
});

test('loadConfig validates and builds a complete R|Protocol configuration', () => {
  const config = loadConfig({
    RITHMIC_WS_URL: 'wss://example.invalid:443',
    RITHMIC_SYSTEM: 'Rithmic Test',
    RITHMIC_USER: 'user',
    RITHMIC_PASSWORD: 'secret',
    RITHMIC_SYMBOL: 'esh7',
    RITHMIC_EXCHANGE: 'cme',
  });
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3000);
  assert.equal(config.provider, 'rprotocol');
  assert.equal(config.barPeriodSec, 60);
  assert.equal(config.historyHours, 48);
  assert.equal(config.rprotocol?.symbol, 'ESH7');
  assert.equal(config.rprotocol?.exchange, 'CME');
  assert.equal(config.rprotocol?.symbolMode, 'explicit');
  assert.ok(config.rprotocol?.caFile, 'default bundled CA file should resolve');
  assert.ok(config.maxBars >= 5000);

  assert.throws(() => loadConfig({}), /RITHMIC_WS_URL/);
  assert.throws(
    () => loadConfig({
      DATA_PROVIDER: 'bogus',
    }),
    /DATA_PROVIDER/,
  );
  assert.throws(
    () => loadConfig({
      RITHMIC_WS_URL: 'wss://example.invalid',
      RITHMIC_SYSTEM: 'x',
      RITHMIC_USER: 'u',
      RITHMIC_PASSWORD: 'p',
      RITHMIC_SYMBOL: 'ESH7',
      RITHMIC_EXCHANGE: 'CME',
      BAR_PERIOD: '7',
    }),
    /BAR_PERIOD/,
  );
  assert.throws(
    () => loadConfig({
      RITHMIC_WS_URL: 'https://example.invalid',
      RITHMIC_SYSTEM: 'x',
      RITHMIC_USER: 'u',
      RITHMIC_PASSWORD: 'p',
      RITHMIC_SYMBOL: 'ESH7',
      RITHMIC_EXCHANGE: 'CME',
    }),
    /RITHMIC_WS_URL/,
  );
});

test('loadConfig builds plugin configuration without requiring direct Rithmic credentials', () => {
  const config = loadConfig({
    DATA_PROVIDER: 'plugin',
    PLUGIN_BRIDGE_HTTP_URL: 'http://127.0.0.1:39001/',
    PLUGIN_BRIDGE_WS_URL: 'ws://127.0.0.1:39001/v1/stream',
    PLUGIN_BRIDGE_TOKEN: 'token',
    PLUGIN_SYMBOL: 'esh7',
    PLUGIN_EXCHANGE: 'cme',
  });
  assert.equal(config.provider, 'plugin');
  assert.equal(config.plugin?.symbol, 'ESH7');
  assert.equal(config.plugin?.exchange, 'CME');
  assert.equal(config.rprotocol, undefined);

  assert.throws(
    () => loadConfig({
      DATA_PROVIDER: 'plugin',
      PLUGIN_BRIDGE_HTTP_URL: 'http://127.0.0.1:39001',
      PLUGIN_BRIDGE_WS_URL: 'ws://127.0.0.1:39001/v1/stream',
      PLUGIN_BRIDGE_TOKEN: '',
      PLUGIN_SYMBOL: 'ESH7',
      PLUGIN_EXCHANGE: 'CME',
    }),
    /PLUGIN_BRIDGE_TOKEN/,
  );
});
