import test from 'node:test';
import assert from 'node:assert/strict';
import { TransportLab } from '../../src/simulator.mjs';

test('proposed: stale backup telemetry during verification causes rollback', () => {
  let now = 100000;
  const lab = new TransportLab(() => now);
  const tick = (ms) => { now += ms; return lab.tick(); };

  lab.setLinkCondition('fiber-backhaul', 'degraded');
  tick(2000);
  let state = tick(2000);
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.sites['site-1'].trial.samples.length, 0);

  lab.setPaused(true);
  state = tick(6000);
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.sites['site-1'].trial.samples.length, 0);

  state = tick(1);
  assert.equal(state.sites['site-1'].route, 'A', 'STALE_BACKUP_MUST_ROLL_BACK');
  assert.equal(state.sites['site-1'].trial, null);
  assert.equal(state.sites['site-1'].workflow.status, 'rolled-back');
  assert.match(state.sites['site-1'].workflow.reason, /telemetry became stale/);
  assert.equal(state.sites['site-2'].route, 'A');
});
