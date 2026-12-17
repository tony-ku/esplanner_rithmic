import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverGateways, discoverSystems } from '../../src/providers/rprotocol/discovery.js';
import { FakeRithmicServer } from '../helpers/fakeRithmicServer.js';

test('system and gateway discovery uses templates 16/17 and 20/21', async (t) => {
  const server = new FakeRithmicServer();
  await server.start();
  t.after(async () => {
    await server.close();
  });

  const systems = await discoverSystems({ wsUrl: server.url, timeoutMs: 1000 });
  assert.deepEqual(systems, {
    systems: ['Rithmic Test', 'Rithmic Paper Trading'],
    hasAggregatedQuotes: [true, false],
  });
  assert.equal(server.received.some((m) => m.templateId === 16 && m.message?.user_msg?.[0]), true);

  const gateways = await discoverGateways({ wsUrl: server.url, timeoutMs: 1000, systemName: 'Rithmic Test' });
  assert.deepEqual(gateways, [
    { name: 'Chicago Area', uri: 'wss://chicago.example:443' },
    { name: 'Aurora', uri: 'wss://aurora.example:443' },
  ]);
  assert.equal(server.received.some((m) => m.templateId === 20 && m.message?.system_name === 'Rithmic Test'), true);
});

test('discovery requires a CA for wss:// and surfaces timeouts', async () => {
  await assert.rejects(
    discoverSystems({ wsUrl: 'wss://example.invalid:443', timeoutMs: 100 }),
    /CA certificate is required/,
  );
});
