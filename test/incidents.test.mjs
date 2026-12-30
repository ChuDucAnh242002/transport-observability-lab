import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { IncidentMonitor } from '../src/incidents.mjs';
import { createLabServer } from '../src/server.mjs';
import { TransportLab } from '../src/simulator.mjs';

async function dashboard(t) {
  let now = 100000;
  const lab = new TransportLab(() => now);
  const server = createLabServer({ lab });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  const state = async () => {
    const response = await fetch(`${base}/api/state`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const post = async (path, body = {}) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const tick = (ms = 2000) => { now += ms; lab.tick(); };
  return { lab, state, post, tick, advance: (ms) => { now += ms; } };
}

test('HTTP workflow reports only sustained degradation and resolves after three fresh healthy samples', async (t) => {
  const { lab, state, post, tick } = await dashboard(t);
  const initialRoute = lab.snapshot().route;
  await post('/api/link-condition', { id: 'optical-fronthaul-2', condition: 'degraded' });
  for (let i = 0; i < 14; i++) tick();
  let current = await state();
  assert.equal(current.degradation.incidents.length, 0);
  assert.equal(current.degradation.links.find((link) => link.linkId === 'optical-fronthaul-2').observedMs, 28000);
  tick();
  current = await state();
  assert.equal(current.degradation.incidents.length, 1);
  const incident = current.degradation.incidents[0];
  assert.equal(incident.status, 'active');
  assert.equal(incident.linkId, 'optical-fronthaul-2');
  assert.equal(incident.detectedAt - incident.startedAt, 30000);
  assert.ok(incident.evidence.values.received_power_dbm < -22);
  assert.match(incident.explanation, /cause is unknown/);
  assert.equal(current.route, initialRoute);
  for (let i = 0; i < 5; i++) await state();
  assert.equal((await state()).degradation.incidents.length, 1);
  await post('/api/link-condition', { id: 'optical-fronthaul-2', condition: 'healthy' });
  current = await state();
  assert.equal(current.degradation.incidents[0].status, 'recovering');
  assert.equal(current.degradation.incidents[0].recoverySamples, 1);
  for (let i = 0; i < 3; i++) await state();
  assert.equal((await state()).degradation.incidents[0].recoverySamples, 1);
  tick();
  assert.equal((await state()).degradation.incidents[0].status, 'recovering');
  tick();
  current = await state();
  assert.equal(current.degradation.incidents[0].status, 'resolved');
  assert.equal(current.degradation.incidents[0].recoverySamples, 3);
  assert.ok(current.degradation.incidents[0].evidence.values.received_power_dbm < -22);
  assert.equal(current.route, initialRoute);
  await post('/api/reset');
  assert.deepEqual((await state()).degradation.incidents, []);
});

test('short faults do not open incidents and separate links have independent persistence windows', async (t) => {
  const { state, post, tick } = await dashboard(t);
  await post('/api/link-condition', { id: 'optical-fronthaul-2', condition: 'degraded' });
  for (let i = 0; i < 5; i++) tick();
  await post('/api/link-condition', { id: 'optical-fronthaul-2', condition: 'healthy' });
  for (let i = 0; i < 2; i++) tick();
  assert.equal((await state()).degradation.incidents.length, 0);

  await post('/api/link-condition', { id: 'optical-fronthaul-2', condition: 'degraded' });
  for (let i = 0; i < 5; i++) tick();
  await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'degraded' });
  for (let i = 0; i < 10; i++) tick();
  let current = await state();
  assert.deepEqual(current.degradation.incidents.map((incident) => incident.linkId), ['optical-fronthaul-2']);
  for (let i = 0; i < 5; i++) tick();
  current = await state();
  assert.deepEqual(new Set(current.degradation.incidents.map((incident) => incident.linkId)),
    new Set(['optical-fronthaul-2', 'microwave-backhaul']));
  const microwave = current.degradation.incidents.find((incident) => incident.linkId === 'microwave-backhaul');
  assert.match(microwave.explanation, /cause is unknown/);
  assert.ok(microwave.evidence.values.rx_power_dbm < -70);
  assert.ok(microwave.evidence.values.capacity_mbps < 100);
  assert.equal(current.route, 'A');
});

test('pause and stale reads mark incidents unknown and restart recovery evidence', async (t) => {
  const { state, post, tick, advance } = await dashboard(t);
  await post('/api/link-condition', { id: 'optical-fronthaul-2', condition: 'degraded' });
  for (let i = 0; i < 15; i++) tick();
  await post('/api/link-condition', { id: 'optical-fronthaul-2', condition: 'healthy' });
  assert.equal((await state()).degradation.incidents[0].recoverySamples, 1);
  await post('/api/pause', { paused: true });
  let current = await state();
  assert.equal(current.degradation.incidents[0].status, 'unknown');
  assert.equal(current.degradation.incidents[0].recoverySamples, 0);
  advance(12000);
  assert.equal((await state()).degradation.incidents[0].status, 'unknown');
  await post('/api/pause', { paused: false });
  current = await state();
  assert.equal(current.degradation.incidents[0].status, 'recovering');
  assert.equal(current.degradation.incidents[0].recoverySamples, 1);
  tick(); tick();
  assert.equal((await state()).degradation.incidents[0].status, 'resolved');
});

test('missing samples and observation gaps do not count as continuous degradation or recovery', () => {
  const monitor = new IncidentMonitor();
  const linkId = 'optical-fronthaul-2';
  const sample = (at, power) => ({ at, links: { [linkId]: { available: 1, received_power_dbm: power } } });
  const observe = (at, power) => monitor.observe(sample(at, power), false, at);
  for (let at = 0; at <= 20000; at += 2000) observe(at, -30);
  monitor.observe({ at: 22000, links: {} }, false, 22000);
  for (let at = 24000; at <= 52000; at += 2000) observe(at, -30);
  assert.equal(monitor.snapshot(sample(52000, -30), false, 52000).incidents.length, 0);
  observe(54000, -30);
  assert.equal(monitor.snapshot(sample(54000, -30), false, 54000).incidents[0].status, 'active');
  observe(56000, -18);
  assert.equal(monitor.snapshot(sample(56000, -18), false, 56000).incidents[0].recoverySamples, 1);
  observe(64000, -18);
  let incident = monitor.snapshot(sample(64000, -18), false, 64000).incidents[0];
  assert.equal(incident.status, 'recovering');
  assert.equal(incident.recoverySamples, 1);
  observe(66000, -18);
  observe(68000, -18);
  incident = monitor.snapshot(sample(68000, -18), false, 68000).incidents[0];
  assert.equal(incident.status, 'resolved');
});

test('future or invalid samples cannot start an incident', () => {
  const monitor = new IncidentMonitor();
  const invalid = { at: 1000, links: { 'optical-fronthaul-2': { available: 1, received_power_dbm: -100 } } };
  monitor.observe(invalid, false, 1000);
  let state = monitor.snapshot(invalid, false, 1000);
  assert.equal(state.links.find((link) => link.linkId === 'optical-fronthaul-2').state, 'unknown');
  invalid.links['optical-fronthaul-2'].received_power_dbm = -30;
  monitor.observe(invalid, false, 999);
  state = monitor.snapshot(invalid, false, 999);
  assert.equal(state.links.find((link) => link.linkId === 'optical-fronthaul-2').state, 'unknown');
  assert.equal(state.incidents.length, 0);
});

test('clock reversal and repeated timestamps cannot manufacture recovery observations', () => {
  const monitor = new IncidentMonitor();
  const linkId = 'optical-fronthaul-2';
  const sample = (at, power) => ({ at, links: { [linkId]: { available: 1, received_power_dbm: power } } });
  const observe = (at, power) => monitor.observe(sample(at, power), false, at);
  for (let at = 0; at <= 30000; at += 2000) observe(at, -30);
  observe(32000, -18);
  monitor.observe({ at: 32000, links: {} }, false, 32000);
  observe(32000, -18);
  let incident = monitor.snapshot(sample(32000, -18), false, 32000).incidents[0];
  assert.equal(incident.status, 'recovering');
  assert.equal(incident.recoverySamples, 0);
  observe(30000, -18);
  incident = monitor.snapshot(sample(30000, -18), false, 30000).incidents[0];
  assert.equal(incident.status, 'unknown');
  observe(34000, -18);
  observe(36000, -18);
  incident = monitor.snapshot(sample(36000, -18), false, 36000).incidents[0];
  assert.equal(incident.status, 'recovering');
  assert.equal(incident.recoverySamples, 2);
  observe(38000, -18);
  assert.equal(monitor.snapshot(sample(38000, -18), false, 38000).incidents[0].status, 'resolved');
});

test('a renewed fault interrupts healthy recovery', () => {
  const monitor = new IncidentMonitor();
  const linkId = 'optical-fronthaul-2';
  const sample = (at, power) => ({ at, links: { [linkId]: { available: 1, received_power_dbm: power } } });
  const observe = (at, power) => monitor.observe(sample(at, power), false, at);
  for (let at = 0; at <= 30000; at += 2000) observe(at, -30);
  observe(32000, -18);
  observe(34000, -18);
  observe(36000, -30);
  observe(38000, -18);
  let incident = monitor.snapshot(sample(38000, -18), false, 38000).incidents[0];
  assert.equal(incident.status, 'recovering');
  assert.equal(incident.recoverySamples, 1);
  observe(40000, -18);
  observe(42000, -18);
  incident = monitor.snapshot(sample(42000, -18), false, 42000).incidents[0];
  assert.equal(incident.status, 'resolved');
});
