import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createLabServer } from '../src/server.mjs';
import { simulatedDiscoverySource } from '../src/discovery-fixture.mjs';
import { TransportLab } from '../src/simulator.mjs';

async function startServer(t, { provider = simulatedDiscoverySource, clock = () => 100000 } = {}) {
  const lab = new TransportLab(() => 100000);
  const server = createLabServer({
    lab,
    discoveryProvider: provider,
    discoveryClock: clock,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path) => {
    const response = await fetch(`${base}${path}`);
    return { response, body: await response.json() };
  };
  const refresh = async (origin) => {
    const response = await fetch(`${base}/api/discovery/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      body: JSON.stringify({}),
    });
    return { response, body: await response.json() };
  };
  return { lab, get, refresh };
}

function assertSnapshotRelationships(snapshot) {
  for (const category of ['nodes', 'links', 'services', 'inventory']) {
    const ids = snapshot[category].map((record) => record.id);
    assert.equal(new Set(ids).size, ids.length, `${category} IDs should be unique`);
  }
  const nodes = new Set(snapshot.nodes.map((node) => node.id));
  const links = new Set(snapshot.links.map((link) => link.id));
  for (const link of snapshot.links) {
    assert.ok(nodes.has(link.sourceNodeId), `unknown source node on ${link.id}`);
    assert.ok(nodes.has(link.targetNodeId), `unknown target node on ${link.id}`);
  }
  for (const service of snapshot.services) {
    assert.ok(nodes.has(service.sourceNodeId), `unknown source node on ${service.id}`);
    assert.ok(nodes.has(service.targetNodeId), `unknown target node on ${service.id}`);
    assert.ok(service.linkIds.every((id) => links.has(id)), `unknown link on ${service.id}`);
  }
  for (const item of snapshot.inventory) {
    assert.ok(nodes.has(item.nodeId), `unknown inventory node on ${item.id}`);
  }
}

test('discovery returns a complete simulated node, link, service and inventory snapshot', async (t) => {
  const { get, refresh } = await startServer(t);
  const initial = await get('/api/discovery/snapshot');
  assert.equal(initial.response.status, 200);
  assert.equal(initial.body.status, 'not-run');
  assert.equal(initial.body.snapshot, null);

  const result = await refresh();
  assert.equal(result.response.status, 200);
  assert.equal(result.body.status, 'completed');
  assert.equal(result.body.source, 'simulated');
  assert.equal(result.body.latestRun.status, 'completed');
  assert.equal(result.body.snapshot.schemaVersion, 1);
  assert.ok(Number.isFinite(result.body.snapshot.discoveredAt));
  assert.equal(result.body.snapshot.provenance, 'simulated');
  for (const category of ['nodes', 'links', 'services', 'inventory']) {
    assert.ok(result.body.snapshot[category].length > 0, `${category} should be discovered`);
  }
  assert.ok(result.body.snapshot.nodes.some((node) => node.productFamily === 'MINI-LINK (simulated)'));
  assertSnapshotRelationships(result.body.snapshot);
});

test('repeated discovery refreshes preserve stable IDs without duplicating records', async (t) => {
  const { refresh } = await startServer(t);
  const first = await refresh();
  const second = await refresh();
  assert.equal(first.response.status, 200);
  assert.equal(second.response.status, 200);
  assert.equal(second.body.latestRun.id, first.body.latestRun.id + 1);
  for (const category of ['nodes', 'links', 'services', 'inventory']) {
    const firstIds = first.body.snapshot[category].map((record) => record.id);
    const secondIds = second.body.snapshot[category].map((record) => record.id);
    assert.deepEqual(secondIds, firstIds, `${category} IDs should be stable across identical runs`);
  }
});

test('invalid or unavailable discovery data reports failure and preserves the last good snapshot', async (t) => {
  let call = 0;
  const provider = async () => {
    call++;
    if (call === 1) return simulatedDiscoverySource();
    if (call === 2) {
      const invalid = await simulatedDiscoverySource();
      invalid.services[0].linkIds = ['missing-link'];
      return invalid;
    }
    throw new Error('mock source unavailable');
  };
  const { get, refresh } = await startServer(t, { provider });
  const successful = await refresh();
  assert.equal(successful.response.status, 200);

  const invalid = await refresh();
  assert.equal(invalid.response.status, 502);
  assert.equal(invalid.body.status, 'unavailable');
  assert.equal(invalid.body.latestRun.status, 'failed');
  assert.match(invalid.body.error, /references an undiscovered node or link/);
  assert.deepEqual(invalid.body.snapshot, successful.body.snapshot);

  const unavailable = await refresh();
  assert.equal(unavailable.response.status, 502);
  assert.equal(unavailable.body.status, 'unavailable');
  assert.match(unavailable.body.error, /mock source unavailable/);
  assert.deepEqual(unavailable.body.snapshot, successful.body.snapshot);
  const current = await get('/api/discovery/snapshot');
  assert.deepEqual(current.body.snapshot, successful.body.snapshot);
});

test('discovery rejects cross-origin refreshes and leaves routing simulation unchanged', async (t) => {
  const { get, refresh, lab } = await startServer(t);
  const blocked = await refresh('http://attacker.example');
  assert.equal(blocked.response.status, 403);
  assert.equal((await get('/api/discovery/snapshot')).body.status, 'not-run');

  const before = lab.snapshot();
  const successful = await refresh();
  const after = lab.snapshot();
  assert.equal(successful.response.status, 200);
  assert.equal(after.route, before.route);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.faults, before.faults);
  assert.deepEqual(after.domainSample, before.domainSample);
});
