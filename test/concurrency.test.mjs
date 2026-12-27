import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { TransportLab } from '../src/simulator.mjs';
import { createLabServer } from '../src/server.mjs';
import { createDistributedService } from '../src/distributed-service.mjs';

test('concurrent dashboard reads do not advance site workflows and active trials reject controls', async (t) => {
  let now = 100000;
  const lab = new TransportLab(() => now);
  const server = createLabServer({ lab });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, data) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const reads = async () => Promise.all(Array.from({ length: 30 }, async () => {
    const response = await fetch(`${base}/api/state`);
    assert.equal(response.status, 200);
    return response.json();
  }));
  const [first, second] = await Promise.all([
    post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' }),
    post('/api/link-condition', { id: 'site-2-fiber-backhaul', condition: 'degraded' }),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const initial = lab.snapshot();
  for (const state of await reads()) {
    for (const id of ['site-1', 'site-2']) {
      assert.equal(state.sites[id].route, 'A');
      assert.equal(state.sites[id].workflow.samples, initial.sites[id].workflow.samples);
    }
  }
  now += 2000; lab.tick();
  now += 2000; lab.tick();
  const verifying = lab.snapshot();
  for (const id of ['site-1', 'site-2']) {
    assert.equal(verifying.sites[id].route, 'B');
    assert.equal(verifying.sites[id].workflow.status, 'verifying');
  }
  const results = await Promise.all([
    post('/api/reset', {}),
    post('/api/link-condition', { id: 'fiber-backhaul', condition: 'healthy' }),
    reads(),
  ]);
  assert.equal(results[0].status, 400);
  assert.equal(results[1].status, 400);
  for (const state of results[2]) {
    for (const id of ['site-1', 'site-2']) {
      assert.equal(state.sites[id].workflow.status, 'verifying');
      assert.deepEqual(state.sites[id].trial.samples, verifying.sites[id].trial.samples);
    }
  }
  now += 2000; lab.tick();
  now += 2000; lab.tick();
  now += 2000; lab.tick();
  for (const id of ['site-1', 'site-2']) {
    assert.equal(lab.snapshot().sites[id].workflow.status, 'completed');
    assert.equal(lab.snapshot().sites[id].route, 'B');
  }
});

test('overlapping collector calls do not republish a sample while publication is in progress', async () => {
  const lab = new TransportLab(() => 100000);
  const state = lab.snapshot();
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const published = [];
  const service = createDistributedService({
    domain: 'ip', node: 'node-1', pod: 'pod-1', clock: () => 100000,
    scenarioURL: 'http://example.test',
    fetcher: async () => new Response(JSON.stringify({
      name: state.scenario, revision: state.revision, paused: state.paused, sample: state.domainSample,
    })),
    agent: { request: async (_path, options) => {
      published.push(JSON.parse(options.body));
      if (published.length === 1) { entered(); await wait; }
      return new Response('{}');
    } },
  });
  const first = service.collect();
  await started;
  try {
    await Promise.all(Array.from({ length: 20 }, () => service.collect()));
    assert.equal(published.length, 1);
  } finally {
    release();
    await first;
  }
  assert.equal(published.length, 11);
  assert.equal(new Set(published.map((sample) => sample.event_id)).size, published.length);
  await service.collect();
  assert.equal(published.length, 11);
});
