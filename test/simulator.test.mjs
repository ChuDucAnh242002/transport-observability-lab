import test from 'node:test';
import assert from 'node:assert/strict';
import { TransportLab } from '../src/simulator.mjs';
import { topology } from '../src/distributed.mjs';

function fixture() {
  let now = 100000;
  const lab = new TransportLab(() => now);
  return { lab, tick(ms = 2000) { now += ms; return lab.tick(); }, advance(ms) { now += ms; } };
}

test('individual links can be degraded, made unavailable and restored independently', () => {
  const { lab } = fixture();
  for (const link of topology.links.filter((item) => item.domain)) {
    lab.setLinkCondition(link.id, 'degraded');
    let state = lab.snapshot();
    const values = state.domainSample.links[link.id];
    if (link.domain === 'optical') assert.ok(values.received_power_dbm < -22, link.id);
    else assert.ok(values.loss_ratio >= 0.02, link.id);
    lab.setLinkCondition(link.id, 'unavailable');
    state = lab.snapshot();
    assert.equal(state.domainSample.links[link.id].available, 0, link.id);
    if (link.medium) assert.equal('loss_ratio' in state.domainSample.links[link.id], false, link.id);
    lab.setLinkCondition(link.id, 'healthy');
    state = lab.snapshot();
    assert.equal(state.domainSample.links[link.id].available, 1, link.id);
    assert.equal(state.faults[link.id], undefined);
  }
  lab.setLinkCondition('fiber-backhaul', 'degraded');
  lab.setLinkCondition('site-2-microwave-backhaul', 'unavailable');
  assert.equal(lab.snapshot().faults['fiber-backhaul'], 'degraded');
  assert.equal(lab.snapshot().domainSample.links['site-2-microwave-backhaul'].available, 0);
  lab.setLinkCondition('fiber-backhaul', 'healthy');
  assert.equal(lab.snapshot().domainSample.links['site-2-microwave-backhaul'].available, 0);
  lab.reset();
  assert.deepEqual(lab.snapshot().faults, {});
});

test('link controls preserve workflow safety and support an unavailable active fiber', () => {
  const f = fixture();
  assert.throws(() => f.lab.setLinkCondition('site-interconnect', 'degraded'), /unmeasured/);
  assert.throws(() => f.lab.setLinkCondition('fiber-backhaul', 'bad'), /Invalid/);
  f.lab.setLinkCondition('fiber-backhaul', 'unavailable');
  assert.equal(f.lab.snapshot().measurements.A.available, false);
  assert.equal(f.lab.snapshot().recommendation.eligible, true);
  f.lab.setLinkCondition('microwave-backhaul', 'unavailable');
  assert.equal(f.lab.snapshot().recommendation.eligible, false);
  f.lab.setLinkCondition('microwave-backhaul', 'healthy');
  f.tick(); f.tick();
  const proposal = f.lab.snapshot().workflow;
  assert.equal(proposal.status, 'verifying');
  assert.equal(f.lab.snapshot().route, 'B');
  assert.throws(() => f.lab.setLinkCondition('fiber-backhaul', 'healthy'), /active trial/);
  f.tick(); f.tick(); f.tick();
  assert.equal(f.lab.snapshot().route, 'B');
  assert.equal(f.lab.snapshot().workflow.status, 'completed');
  f.lab.setPaused(true);
  assert.throws(() => f.lab.setLinkCondition('fiber-backhaul', 'healthy'), /Resume/);
  f.lab.setPaused(false);
  f.lab.setScenario('rollback');
  assert.deepEqual(f.lab.snapshot().faults, {});
  assert.throws(() => f.lab.setLinkCondition('fiber-backhaul', 'healthy'), /advanced scenario/);
});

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

test('service inventory follows each site route and distinguishes fronthaul impact', () => {
  const { lab, tick, advance } = fixture();
  let [interactive, uplink] = lab.snapshot().services;
  assert.equal(interactive.status, 'meets-checks');
  assert.equal(uplink.status, 'meets-checks');
  assert.deepEqual(interactive.links, ['optical-fronthaul', 'site-interconnect', 'fiber-backhaul']);
  assert.deepEqual(uplink.links, ['site-2-optical-fronthaul', 'site-2-interconnect', 'site-2-fiber-backhaul']);
  lab.setLinkCondition('fiber-backhaul', 'degraded');
  interactive = lab.snapshot().services[0];
  assert.equal(interactive.status, 'violation');
  assert.match(interactive.reasons.join(' '), /RTT/);
  assert.match(interactive.remediation, /standby backhaul meets/);
  tick(); tick(); tick(); tick(); tick();
  assert.equal(lab.snapshot().services[0].links[2], 'microwave-backhaul');
  lab.setLinkCondition('optical-fronthaul', 'degraded');
  interactive = lab.snapshot().services[0];
  assert.equal(interactive.status, 'at-risk');
  assert.match(interactive.reasons.join(' '), /uncertain/);
  assert.match(interactive.remediation, /cannot repair/);
  lab.setLinkCondition('optical-fronthaul', 'unavailable');
  assert.equal(lab.snapshot().services[0].status, 'violation');
  assert.equal(lab.snapshot().services[1].status, 'meets-checks');
  lab.setPaused(true);
  assert.equal(lab.snapshot().services[0].status, 'unknown');
  assert.equal(lab.snapshot().services[0].path.throughputMbps, null);
  lab.setPaused(false);
  advance(6001);
  assert.equal(lab.snapshot().services[1].status, 'unknown');
});

test('service policies block otherwise healthy backup routes and verification rolls back on service failure', () => {
  const { lab, tick } = fixture();
  lab.setLinkCondition('fiber-backhaul', 'degraded');
  lab.measurements.B.delayMs = 31;
  assert.equal(lab.measurements.B.loss < 0.02, true);
  assert.match(lab.recommendation().reason, /modeled checks for Interactive service.*RTT/);
  lab.sample(lab.clock());
  lab.apply();
  lab.faults['optical-fronthaul'] = 'unavailable';
  tick(); tick(); tick();
  assert.equal(lab.route, 'A');
  assert.match(lab.events[0].message, /service checks failed/);
});

test('uplink capacity estimate can reject a healthy backup and uses strict policy boundaries', () => {
  const { lab } = fixture();
  lab.setLinkCondition('site-2-fiber-backhaul', 'degraded');
  const backup = lab.site2.measurements.B;
  backup.utilization = 0.3;
  backup.loss = 0;
  lab.domainSample.links['site-2-microwave-backhaul'].capacity_mbps = 50 / 0.7;
  assert.equal(lab.recommendation(lab.clock(), 'site-2').eligible, true);
  lab.domainSample.links['site-2-microwave-backhaul'].capacity_mbps = 70;
  assert.match(lab.recommendation(lab.clock(), 'site-2').reason, /throughput/);
});

test('timing references expose their dependencies and source disagreement remains uncertain', () => {
  const { lab, tick } = fixture();
  let state = lab.snapshot();
  assert.equal(state.synchronization['site-1'].clockState, 'locked');
  assert.match(state.synchronization['site-1'].sources.ptp.dependency, /fiber-backhaul/);
  assert.equal(state.services[0].timing.activeSource, 'gnss');
  assert.equal(state.services[0].status, 'meets-checks');

  const routeBefore = state.route;
  const availabilityBefore = [state.measurements.A.available, state.measurements.B.available];
  lab.setTimingCondition('site-1', 'comparison', 'disagreement');
  tick();
  state = lab.snapshot();
  assert.equal(state.route, routeBefore);
  assert.deepEqual([state.measurements.A.available, state.measurements.B.available], availabilityBefore);
  assert.equal(state.synchronization['site-1'].anomaly.status, 'uncertain');
  assert.match(state.synchronization['site-1'].anomaly.reason, /cause is undetermined/);
  assert.equal(state.services[0].status, 'at-risk');
  assert.match(state.services[0].reasons.join(' '), /cause is uncertain/);
});

test('GNSS loss switches to PTP only after fresh checks and successful verification', () => {
  const { lab, tick } = fixture();
  lab.setTimingCondition('site-1', 'gnss', 'unavailable');
  tick(); tick(); tick();
  let timing = lab.snapshot().synchronization['site-1'];
  assert.equal(timing.clockState, 'switching');
  assert.equal(timing.selectedSource, 'gnss');
  assert.equal(timing.activeSource, 'ptp');
  assert.equal(timing.workflow.samples, 0);
  assert.match(lab.snapshot().services[0].remediation, /verification/);
  assert.throws(() => lab.setTimingCondition('site-1', 'ptp', 'unavailable'), /verification/);

  tick(); tick(); tick();
  timing = lab.snapshot().synchronization['site-1'];
  assert.equal(timing.clockState, 'locked');
  assert.equal(timing.selectedSource, 'ptp');
  assert.equal(timing.workflow.status, 'monitoring');
  assert.match(timing.lastOutcome, /Verified and locked to PTP/);
  assert.equal(lab.snapshot().services[0].status, 'meets-checks');
});

test('loss of both references enters holdover and timing uncertainty grows', () => {
  const { lab, tick } = fixture();
  lab.setTimingCondition('site-1', 'gnss', 'unavailable');
  lab.setTimingCondition('site-1', 'ptp', 'unavailable');
  tick();
  const initial = lab.snapshot().synchronization['site-1'];
  assert.equal(initial.clockState, 'holdover');
  assert.equal(lab.snapshot().services[0].status, 'at-risk');
  tick(2000);
  const later = lab.snapshot().synchronization['site-1'];
  assert.ok(later.holdoverSeconds > initial.holdoverSeconds);
  assert.ok(later.estimatedErrorNs > initial.estimatedErrorNs);
  assert.ok(later.uncertaintyNs > initial.uncertaintyNs);
});
