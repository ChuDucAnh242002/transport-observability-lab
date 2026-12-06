import test from 'node:test';
import assert from 'node:assert/strict';
import { TransportLab } from '../src/simulator.mjs';

function fixture() {
  let now = 100000;
  const lab = new TransportLab(() => now);
  return { lab, tick(ms = 2000) { now += ms; return lab.tick(); }, advance(ms) { now += ms; } };
}

test('healthy path is not changed, degraded path recommends and verifies a better route', () => {
  const { lab, tick } = fixture();
  assert.equal(lab.recommendation().eligible, false);
  lab.setScenario('degraded');
  assert.equal(lab.recommendation().eligible, true);
  lab.apply();
  assert.equal(lab.snapshot().route, 'B');
  tick(); tick(); tick();
  const state = lab.snapshot();
  assert.equal(state.route, 'B');
  assert.equal(state.trial, null);
  assert.match(state.events[0].message, /Kept/);
  assert.ok(state.events[0].observed.loss < state.events[0].baseline.loss);
  assert.ok(state.events[0].observed.delayMs < state.events[0].baseline.delayMs);
});

test('unavailable backup, stale measurements and paused telemetry block actions', () => {
  const { lab, advance } = fixture();
  lab.setScenario('backup-unavailable');
  assert.match(lab.recommendation().reason, /unavailable/);
  assert.throws(() => lab.apply(), /unavailable/);
  lab.setScenario('degraded');
  lab.setPaused(true);
  assert.throws(() => lab.apply(), /paused/);
  lab.setPaused(false);
  advance(6001);
  assert.throws(() => lab.apply(), /stale/);
});

test('recommendation uses inclusive degradation thresholds and requires both improvements', () => {
  const { lab } = fixture();
  const a = lab.measurements.A;
  const b = lab.measurements.B;
  for (const [field, threshold] of [['loss', 0.02], ['delayMs', 50], ['utilization', 0.85]]) {
    Object.assign(a, { loss: 0.001, delayMs: 16, utilization: 0.3 });
    Object.assign(b, { loss: 0.0005, delayMs: 15, utilization: 0.2 });
    a[field] = threshold;
    assert.equal(lab.recommendation().eligible, true, field);
  }
  Object.assign(a, { loss: 0.02, delayMs: 20, utilization: 0.3 });
  b.delayMs = a.delayMs;
  assert.match(lab.recommendation().reason, /both loss and delay/);
});

test('failed path after switch rolls back and records the before and after', () => {
  const { lab, tick } = fixture();
  lab.setScenario('rollback');
  lab.apply();
  tick(); tick(); tick();
  const state = lab.snapshot();
  assert.equal(state.route, 'A');
  assert.equal(state.trial, null);
  assert.match(state.events[0].message, /Rolled back/);
  assert.ok(state.events[0].observed.loss > state.events[0].baseline.loss);
});

test('pausing after a switch rolls back on stale telemetry, even without new samples', () => {
  const { lab, tick } = fixture();
  lab.setScenario('degraded');
  lab.apply();
  lab.setPaused(true);
  tick(7000);
  assert.equal(lab.snapshot().route, 'A');
  assert.match(lab.snapshot().events[0].message, /stale/);
});

test('trial times out without enough distinct observations', () => {
  const { lab, tick } = fixture();
  lab.setScenario('degraded');
  lab.apply();
  tick(10000);
  assert.equal(lab.snapshot().route, 'A');
  assert.match(lab.snapshot().events[0].message, /timed out/);
});

test('cannot reset or change scenario while a trial is in progress', () => {
  const { lab } = fixture();
  lab.setScenario('degraded');
  lab.apply();
  assert.throws(() => lab.reset(), /active trial/);
  assert.throws(() => lab.setScenario('normal'), /active trial/);
});

test('IP fault follows the active route and the trial rolls back when it follows the switch', () => {
  const { lab, tick } = fixture();
  lab.setScenario('ip-fault');
  let state = lab.snapshot();
  assert.equal(state.domainSample.metrics.ip.loss_ratio, state.measurements.A.loss);
  assert.equal(state.recommendation.eligible, true);
  lab.apply();
  state = lab.snapshot();
  assert.equal(state.domainSample.route, 'B');
  assert.equal(state.domainSample.scenario.revision, state.revision);
  assert.equal(state.domainSample.metrics.ip.loss_ratio, state.measurements.B.loss);
  assert.ok(state.measurements.B.loss > state.trial.baseline.loss);
  tick(); tick(); tick();
  state = lab.snapshot();
  assert.equal(state.route, 'A');
  assert.equal(state.domainSample.route, 'A');
  assert.equal(state.domainSample.scenario.revision, state.revision);
  assert.equal(state.domainSample.metrics.ip.loss_ratio, state.measurements.A.loss);
});

test('microwave fault degrades path B without changing active fiber IP', () => {
  const { lab } = fixture();
  lab.setScenario('microwave-only-fault');
  const state = lab.snapshot();
  assert.ok(state.domainSample.metrics.microwave.capacity_mbps < 100);
  assert.ok(state.measurements.B.loss >= 0.02);
  assert.equal(state.domainSample.metrics.ip.loss_ratio, state.measurements.A.loss);
  lab.setPaused(true);
  assert.throws(() => lab.setScenario('normal'), /Resume/);
});

test('a degraded active microwave path can be switched back to healthy fiber', () => {
  const { lab, tick } = fixture();
  lab.setScenario('degraded');
  lab.apply();
  tick(); tick(); tick();
  lab.setScenario('microwave-only-fault');
  assert.equal(lab.recommendation().to, 'A');
  lab.apply();
  assert.equal(lab.snapshot().route, 'A');
  tick(); tick(); tick();
  assert.equal(lab.snapshot().route, 'A');
  assert.match(lab.snapshot().events[0].message, /Kept simulated route A/);
});
