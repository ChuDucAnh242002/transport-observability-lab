import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { TransportLab } from '../src/simulator.mjs';
import { createLabServer } from '../src/server.mjs';

function fixture() {
  let now = 100000;
  const lab = new TransportLab(() => now);
  return { lab, tick(ms = 2000) { now += ms; return lab.tick(); }, advance(ms) { now += ms; } };
}

for (const [siteId, fiber, microwave] of [
  ['site-1', 'fiber-backhaul', 'microwave-backhaul'],
  ['site-2', 'site-2-fiber-backhaul', 'site-2-microwave-backhaul'],
]) {
  test(`${siteId} automatically switches in either direction only on active faults`, () => {
    const f = fixture();
    f.lab.setLinkCondition(fiber, 'degraded');
    let site = f.lab.snapshot().sites[siteId];
    assert.equal(site.workflow.samples, 1);
    f.lab.tick();
    assert.equal(f.lab.snapshot().sites[siteId].workflow.samples, 1);
    f.tick();
    assert.equal(f.lab.snapshot().sites[siteId].route, 'A');
    f.tick();
    site = f.lab.snapshot().sites[siteId];
    assert.equal(site.route, 'B');
    assert.equal(site.workflow.status, 'verifying');
    assert.equal(site.workflow.proposal.to, 'B');
    f.tick(); f.tick(); f.tick();
    site = f.lab.snapshot().sites[siteId];
    assert.equal(site.route, 'B');
    assert.equal(site.workflow.status, 'completed');
    f.lab.setLinkCondition(fiber, 'healthy');
    f.tick(); f.tick(); f.tick();
    assert.equal(f.lab.snapshot().sites[siteId].route, 'B');
    f.lab.setLinkCondition(microwave, 'degraded');
    f.tick(); f.tick();
    assert.equal(f.lab.snapshot().sites[siteId].route, 'A');
    f.tick(); f.tick(); f.tick();
    assert.equal(f.lab.snapshot().sites[siteId].workflow.status, 'completed');
  });

  test(`${siteId} blocks an unhealthy backup and pauses or stale samples`, () => {
    const f = fixture();
    f.lab.setLinkCondition(microwave, 'unavailable');
    f.lab.setLinkCondition(fiber, 'unavailable');
    f.tick(); f.tick();
    assert.equal(f.lab.snapshot().sites[siteId].workflow.status, 'blocked');
    assert.equal(f.lab.snapshot().sites[siteId].route, 'A');
    f.lab.setLinkCondition(microwave, 'healthy');
    f.lab.setPaused(true);
    f.tick(7000);
    assert.equal(f.lab.snapshot().sites[siteId].route, 'A');
    f.lab.setPaused(false);
    f.advance(6001);
    assert.equal(f.lab.snapshot().sites[siteId].workflow.status, 'blocked');
    assert.equal(f.lab.snapshot().sites[siteId].route, 'A');
    f.tick(); f.tick(); f.tick();
    assert.equal(f.lab.snapshot().sites[siteId].route, 'B');
  });
}

test('simultaneous site faults start and verify independently', () => {
  const f = fixture();
  f.lab.setLinkCondition('fiber-backhaul', 'degraded');
  f.lab.setLinkCondition('site-2-fiber-backhaul', 'degraded');
  f.tick(); f.tick();
  let state = f.lab.snapshot();
  for (const id of ['site-1', 'site-2']) {
    assert.equal(state.sites[id].route, 'B');
    assert.equal(state.sites[id].workflow.status, 'verifying');
    assert.equal(state.sites[id].workflow.evidence.pathA.loss, state.sites[id].measurements.A.loss);
  }
  f.tick(); f.tick(); f.tick();
  state = f.lab.snapshot();
  for (const id of ['site-1', 'site-2']) assert.equal(state.sites[id].workflow.status, 'completed');
});

test('one site switching does not reset the other site detection window', () => {
  const f = fixture();
  f.lab.setLinkCondition('fiber-backhaul', 'degraded');
  f.tick();
  f.lab.setLinkCondition('site-2-fiber-backhaul', 'degraded');
  f.tick();
  assert.equal(f.lab.snapshot().sites['site-1'].route, 'B');
  assert.equal(f.lab.snapshot().sites['site-2'].workflow.samples, 2);
  f.tick();
  assert.equal(f.lab.snapshot().sites['site-2'].route, 'B');
});

test('site 2 rolls back if its new backhaul fails while site 1 remains unchanged', () => {
  const f = fixture();
  f.lab.setLinkCondition('site-2-fiber-backhaul', 'degraded');
  f.tick(); f.tick();
  assert.equal(f.lab.snapshot().sites['site-2'].route, 'B');
  f.lab.faults['site-2-microwave-backhaul'] = 'unavailable';
  f.tick();
  const state = f.lab.snapshot();
  assert.equal(state.sites['site-2'].route, 'A');
  assert.equal(state.sites['site-2'].workflow.status, 'rolled-back');
  assert.equal(state.sites['site-1'].route, 'A');
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().sites['site-2'].workflow.status, 'rolled-back');
});

test('a verification sample that is degraded causes rollback even if it improves on baseline', () => {
  const f = fixture();
  f.lab.setLinkCondition('site-2-fiber-backhaul', 'unavailable');
  f.tick(); f.tick();
  f.lab.faults['site-2-microwave-backhaul'] = 'degraded';
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().sites['site-2'].route, 'A');
  assert.equal(f.lab.snapshot().sites['site-2'].workflow.status, 'rolled-back');
});

test('completed decision evidence remains available while the active path stays healthy', () => {
  const f = fixture();
  f.lab.setLinkCondition('site-2-fiber-backhaul', 'degraded');
  f.tick(); f.tick(); f.tick(); f.tick(); f.tick();
  const completed = f.lab.snapshot().sites['site-2'].workflow;
  f.tick(); f.tick();
  const later = f.lab.snapshot().sites['site-2'].workflow;
  assert.equal(later.status, 'completed');
  assert.equal(later.id, completed.id);
  assert.deepEqual(later.evidence, completed.evidence);
});

test('rollback does not repeatedly retry the same fault', () => {
  const f = fixture();
  f.lab.setScenario('rollback');
  f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'verifying');
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'rolled-back');
  assert.equal(f.lab.route, 'A');
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'rolled-back');
  assert.equal(f.lab.route, 'A');
});

test('fronthaul faults do not change either site route', () => {
  const f = fixture();
  f.lab.setLinkCondition('site-2-optical-fronthaul', 'unavailable');
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().sites['site-1'].route, 'A');
  assert.equal(f.lab.snapshot().sites['site-2'].route, 'A');
});

test('per-site workflow discovery remains separate and legacy approval is rejected', async (t) => {
  const upstream = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ candidates: [{ FromID: 'microwave_signal_dbm@link', ToID: 'microwave_capacity_mbps@link', Status: 'confirmed' }] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const url = `http://127.0.0.1:${upstream.address().port}`;
  const f = fixture();
  const server = createLabServer({ lab: f.lab, distributedURLs: { optical: url, microwave: url, ip: url } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  f.lab.setLinkCondition('site-2-fiber-backhaul', 'degraded');
  f.tick(); f.tick();
  server.investigate();
  for (let i = 0; i < 100 && f.lab.site2.workflow.discovery.state === 'checking'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const base = `http://127.0.0.1:${server.address().port}`;
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.sites['site-2'].workflow.discovery.state, 'checked');
  assert.equal(state.sites['site-1'].workflow.discovery.state, 'not-requested');
  assert.equal(state.sites['site-2'].workflow.discovery.domains.microwave.candidates[0].status, 'confirmed');
  const response = await fetch(`${base}/api/workflow/approve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 1 }),
  });
  assert.equal(response.status, 410);
});
