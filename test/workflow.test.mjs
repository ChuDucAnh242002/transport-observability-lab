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

function detect(f) {
  f.lab.setScenario('degraded');
  f.tick();
  f.tick();
  return f.lab.snapshot().workflow;
}

test('workflow waits for distinct degraded samples and verifies an approved trial', () => {
  const f = fixture();
  f.lab.setScenario('degraded');
  assert.equal(f.lab.snapshot().workflow.samples, 1);
  f.lab.tick();
  assert.equal(f.lab.snapshot().workflow.samples, 1);
  f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'collecting');
  f.tick();
  const proposal = f.lab.snapshot().workflow;
  assert.equal(proposal.status, 'awaiting-approval');
  assert.equal(proposal.samples, 3);
  assert.equal(proposal.proposal.to, 'B');
  assert.equal(proposal.evidence.pathA.loss, f.lab.measurements.A.loss);
  assert.equal(f.lab.route, 'A');
  f.lab.workflow.approve(f.lab, proposal.id);
  assert.equal(f.lab.snapshot().workflow.status, 'verifying');
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'completed');
  assert.equal(f.lab.route, 'B');
  assert.match(f.lab.snapshot().workflow.reason, /Kept/);
});

test('unavailable backup, pause, stale telemetry and outdated approvals block a workflow switch', () => {
  const f = fixture();
  f.lab.setScenario('backup-unavailable');
  f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'blocked');
  assert.match(f.lab.snapshot().workflow.reason, /unavailable/);
  assert.throws(() => f.lab.workflow.approve(f.lab, f.lab.workflow.id), /no longer available/);
  const proposal = detect(f);
  f.lab.setPaused(true);
  assert.throws(() => f.lab.workflow.approve(f.lab, proposal.id), /no longer available/);
  assert.equal(f.lab.route, 'A');
  f.lab.setPaused(false);
  f.tick(); f.tick();
  const freshProposal = f.lab.snapshot().workflow;
  assert.equal(freshProposal.status, 'awaiting-approval');
  assert.notEqual(freshProposal.id, proposal.id);
  f.advance(6001);
  assert.throws(() => f.lab.workflow.approve(f.lab, freshProposal.id), /no longer available/);
  assert.equal(f.lab.route, 'A');
});

test('workflow rolls back, avoids repeated proposals, and lets the operator dismiss', () => {
  const f = fixture();
  f.lab.setScenario('rollback');
  f.tick(); f.tick();
  f.lab.workflow.approve(f.lab, f.lab.snapshot().workflow.id);
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'rolled-back');
  assert.equal(f.lab.route, 'A');
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'rolled-back');
  const proposal = detect(f);
  f.lab.workflow.dismiss(f.lab, proposal.id);
  f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'dismissed');
  assert.equal(f.lab.route, 'A');
  assert.throws(() => f.lab.workflow.approve(f.lab, proposal.id), /no longer available/);
});

test('a withdrawn proposal cannot be approved after the backup recovers', () => {
  const f = fixture();
  const proposal = detect(f);
  f.lab.measurements.B.available = false;
  assert.throws(() => f.lab.workflow.approve(f.lab, proposal.id), /no longer available/);
  f.lab.measurements.B.available = true;
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'awaiting-approval');
  assert.notEqual(f.lab.snapshot().workflow.id, proposal.id);
  assert.throws(() => f.lab.workflow.approve(f.lab, proposal.id), /no longer available/);
  assert.equal(f.lab.route, 'A');
});

test('optical faults alone do not trigger a backhaul route proposal', () => {
  const f = fixture();
  f.lab.setScenario('optical-fault');
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().workflow.status, 'monitoring');
  assert.equal(f.lab.snapshot().workflow.proposal, null);
});

test('workflow API checks proposal identity and captures independent agent evidence', async (t) => {
  const upstream = http.createServer((req, res) => {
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
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const proposal = detect(f);
  server.investigate();
  for (let i = 0; i < 100 && f.lab.workflow.discovery.state === 'checking'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.workflow.discovery.state, 'checked');
  assert.equal(state.workflow.discovery.domains.microwave.candidates[0].status, 'confirmed');
  assert.equal((await post('/api/workflow/approve', { id: proposal.id + 1 })).status, 400);
  assert.equal(f.lab.route, 'A');
  assert.equal((await post('/api/workflow/approve', { id: proposal.id })).status, 200);
  assert.equal(f.lab.route, 'B');
});
