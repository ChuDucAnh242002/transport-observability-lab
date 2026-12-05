import test from 'node:test';
import assert from 'node:assert/strict';
import { assess, assertOwned, parsePing, publishProbe } from '../network-lab/experiment.mjs';

test('parses real ping summary and refuses incomplete measurements', () => {
  const sample = '20 packets transmitted, 16 received, 20% packet loss, time 1900ms\nrtt min/avg/max/mdev = 60.100/61.250/62.000/0.200 ms\n';
  assert.deepEqual(parsePing(sample), { sent: 20, received: 16, loss: 0.2, rttMs: 61.25 });
  assert.deepEqual(parsePing('20 packets transmitted, 0 received, 100% packet loss'), { sent: 20, received: 0, loss: 1, rttMs: null });
  assert.throws(() => parsePing('20 packets transmitted, 10 received'), /without average RTT/);
  assert.throws(() => parsePing('unknown'), /packet counts/);
});

test('recommendation requires a degraded active path and two better backup measurements', () => {
  assert.equal(assess({ loss: 0.2, rttMs: 60 }, { loss: 0, rttMs: 1 }).eligible, true);
  assert.equal(assess({ loss: 0, rttMs: 10 }, { loss: 0, rttMs: 1 }).eligible, false);
  assert.equal(assess({ loss: 0.2, rttMs: 60 }, { loss: 0.2, rttMs: 1 }).eligible, false);
  assert.equal(assess({ loss: 1, rttMs: null }, { loss: 0, rttMs: 1 }).eligible, false);
});

test('refuses to operate on a container without the expected ownership label', async () => {
  await assert.rejects(assertOwned(async () => 'different\n'), /not the expected isolated lab/);
  let checked = 0;
  await assertOwned(async () => { checked++; return 'isolated-network-demo\n'; });
  assert.equal(checked, 2);
});

test('packet probe forwards measured samples and omits unavailable RTT', async () => {
  const sent = [];
  const agent = { request: async (_, options) => sent.push(JSON.parse(options.body)) };
  await publishProbe(agent, 'node-x', 'A', { loss: 0.25, rttMs: 80 }, 100000);
  await publishProbe(agent, 'node-x', 'B', { loss: 1, rttMs: null }, 102000);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map((s) => s.subject), ['link:packet-a', 'link:packet-a', 'link:packet-b']);
  assert.deepEqual(sent.map((s) => s.value), [0.25, 80, 1]);
});
