import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { observation, samples, createDistributedService } from '../src/distributed-service.mjs';
import { collectDomains, createScenarioStore, topology } from '../src/distributed.mjs';
import { createLabServer } from '../src/server.mjs';

test('independent and shared faults affect only the modeled domains', () => {
  const at = 100000;
  const normal = Object.fromEntries(['optical', 'microwave', 'ip'].map((name) => [name, observation(name, 'normal', at)]));
  const optical = observation('optical', 'optical-fault', at);
  assert.ok(optical.received_power_dbm < normal.optical.received_power_dbm);
  assert.deepEqual(observation('microwave', 'optical-fault', at), normal.microwave);
  assert.deepEqual(observation('ip', 'optical-fault', at), normal.ip);
  assert.ok(observation('microwave', 'microwave-only-fault', at).capacity_mbps < normal.microwave.capacity_mbps);
  assert.deepEqual(observation('ip', 'microwave-only-fault', at), normal.ip);
  assert.ok(observation('ip', 'ip-fault', at).loss_ratio > normal.ip.loss_ratio);
  assert.deepEqual(observation('microwave', 'ip-fault', at), normal.microwave);
  for (const fault of ['microwave-fault', 'shared-fault']) {
    assert.ok(observation('microwave', fault, at).capacity_mbps < normal.microwave.capacity_mbps);
    assert.ok(observation('ip', fault, at).loss_ratio > normal.ip.loss_ratio);
    assert.equal(observation('ip', fault, at).control_wave, normal.ip.control_wave);
    assert.deepEqual(observation('optical', fault, at), normal.optical);
  }
  assert.equal(topology.links.find((l) => l.id === 'optical-fronthaul').role, 'fronthaul');
  assert.equal(topology.links.find((l) => l.id === 'microwave-backhaul').carries, 'ip');
});

test('each domain uses its actual node and distinct subject', () => {
  const metrics = observation('microwave', 'normal', 100000);
  const result = samples('microwave', metrics, 'worker-2', 100000);
  assert.ok(result.every((s) => s.node_id === 'worker-2' && s.subject === 'link:microwave-backhaul' && s.timestamp_unix === 100));
  assert.notEqual(result[0].event_id, result[1].event_id);
});

test('scenario revisions are explicit and invalid values do not change state', () => {
  const store = createScenarioStore(() => 123);
  assert.equal(store.set('shared-fault').revision, 1);
  assert.throws(() => store.set('unknown'), /Invalid/);
  assert.equal(store.get().name, 'shared-fault');
});

test('collector reports scenario failures and never publishes fabricated samples', async () => {
  let published = 0;
  const service = createDistributedService({
    domain: 'ip', node: 'node-1', pod: 'pod-1',
    agent: { request: async () => { published++; } },
    scenarioURL: 'http://example.test', fetcher: async () => { throw new Error('unreachable'); },
  });
  await service.collect();
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  try {
    const data = await (await fetch(`http://127.0.0.1:${service.server.address().port}/observation`)).json();
    assert.equal(data.status.state, 'error');
    assert.match(data.status.error, /unreachable/);
    assert.equal(data.current, null);
    assert.equal(published, 0);
  } finally { service.server.close(); }
});

test('collector publishes its domain samples and rejects a different agent owner', async () => {
  const sent = [];
  const agent = {
    request: async (path, options) => {
      if (path === '/ingest-sample') { sent.push(JSON.parse(options.body)); return new Response('{}'); }
      if (path === '/state') return new Response(JSON.stringify({ owner: 'other-node' }));
      return new Response('[]');
    },
  };
  const service = createDistributedService({
    domain: 'microwave', node: 'node-1', pod: 'pod-1', agent, clock: () => 100000,
    scenarioURL: 'http://example.test', fetcher: async () => new Response(JSON.stringify({ name: 'shared-fault', revision: 3 })),
  });
  await service.collect();
  assert.equal(sent.length, 2);
  assert.ok(sent.every((row) => row.node_id === 'node-1' && row.subject === 'link:microwave-backhaul'));
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  try {
    const base = `http://127.0.0.1:${service.server.address().port}`;
    const observation = await (await fetch(`${base}/observation`)).json();
    assert.equal(observation.current.scenario.revision, 3);
    assert.equal(observation.current.pod, 'pod-1');
    assert.equal(observation.status.state, 'connected');
    const insights = await fetch(`${base}/insights`);
    assert.equal(insights.status, 502);
    assert.match((await insights.json()).error, /owner mismatch/);
  } finally { service.server.close(); }
});

test('aggregation keeps agent maps separate and exposes a failed domain', async () => {
  const urls = { optical: 'http://optical', microwave: 'http://microwave', ip: 'http://ip' };
  const result = await collectDomains(urls, '/insights', async (url) => {
    if (url.includes('microwave')) throw new Error('offline');
    return new Response(JSON.stringify({ node: 'same-node', source: url, candidates: [] }));
  });
  assert.equal(result.microwave.ok, false);
  assert.match(result.microwave.error, /offline/);
  assert.equal(result.optical.data.node, 'same-node');
  assert.notEqual(result.optical.data.source, result.ip.data.source);
  assert.equal(result.optical.data.candidates.length, 0);
});

test('dashboard rejects cross-origin and invalid domain scenario changes', async (t) => {
  const server = createLabServer({ distributedURLs: { optical: 'http://unused', microwave: 'http://unused', ip: 'http://unused' } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const set = (scenario, origin) => fetch(`${base}/api/domain-scenario`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify({ scenario }),
  });
  assert.equal((await set('shared-fault', 'http://other.test')).status, 403);
  assert.equal((await set('invalid')).status, 400);
  assert.equal((await set('shared-fault')).status, 200);
  assert.equal((await (await fetch(`${base}/api/domain-scenario`)).json()).name, 'shared-fault');
});
