import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { samples, createDistributedService } from '../src/distributed-service.mjs';
import { collectDomains, observation, topology } from '../src/distributed.mjs';
import { createLabServer } from '../src/server.mjs';
import { TransportLab } from '../src/simulator.mjs';
import { activeLink, linkStatus } from '../frontend/src/topology.ts';

test('one simulation couples path metrics and relevant domain faults', () => {
  const at = 100000;
  const state = (scenario) => { const lab = new TransportLab(() => at); lab.setScenario(scenario); return lab.snapshot(); };
  const normal = state('normal'), optical = state('optical-fault'), microwave = state('microwave-fault');
  assert.ok(optical.domainSample.metrics.optical.received_power_dbm < normal.domainSample.metrics.optical.received_power_dbm);
  assert.deepEqual(optical.measurements.A, normal.measurements.A);
  assert.ok(microwave.domainSample.metrics.microwave.capacity_mbps < 100);
  assert.ok(microwave.measurements.B.loss >= 0.02);
  assert.equal(microwave.domainSample.metrics.ip.loss_ratio, microwave.measurements.A.loss);
  assert.ok(state('degraded').measurements.A.loss >= 0.02);
  assert.equal(topology.links.find((l) => l.id === 'optical-fronthaul').role, 'fronthaul');
  assert.equal(topology.links.find((l) => l.id === 'microwave-backhaul').carries, 'ip');
});

test('fictional topology locations cover every node and all links reference them', () => {
  for (const node of topology.nodes) {
    const location = topology.locations[node];
    assert.ok(Array.isArray(location) && location.length === 2);
    assert.ok(location[0] >= -90 && location[0] <= 90 && location[1] >= -180 && location[1] <= 180);
  }
  for (const link of topology.links) {
    assert.ok(topology.locations[link.from] && topology.locations[link.to]);
  }
});

test('expanded topology supplies distinct link measurements without changing Site 1 routing', () => {
  const lab = new TransportLab(() => 100000);
  const normal = lab.snapshot();
  const links = normal.domainSample.links;
  assert.equal(topology.links.filter((link) => link.role === 'fronthaul').length, 3);
  assert.equal(topology.links.filter((link) => link.medium).length, 4);
  assert.equal(Object.keys(links).length, 7);
  assert.equal(links['fiber-backhaul'].loss_ratio, normal.measurements.A.loss);
  assert.equal(links['microwave-backhaul'].loss_ratio, normal.measurements.B.loss);
  assert.notEqual(links['optical-fronthaul'].received_power_dbm, links['optical-fronthaul-2'].received_power_dbm);
  lab.setScenario('degraded');
  const fault = lab.snapshot();
  assert.deepEqual(fault.domainSample.links['site-2-fiber-backhaul'], links['site-2-fiber-backhaul']);
  assert.deepEqual(fault.domainSample.links['site-2-microwave-backhaul'], links['site-2-microwave-backhaul']);
  assert.equal(fault.recommendation.eligible, true);
  lab.setScenario('backup-unavailable');
  assert.equal(lab.snapshot().domainSample.links['microwave-backhaul'].available, 0);
  assert.equal('loss_ratio' in lab.snapshot().domainSample.links['microwave-backhaul'], false);
});

test('new link health requires its own fresh domain observation', () => {
  const now = 100000;
  const lab = new TransportLab(() => now);
  const state = lab.snapshot();
  const scenario = state.domainSample.scenario;
  const link = topology.links.find((item) => item.id === 'site-2-fiber-backhaul');
  const current = { at: now, scenario, links: state.domainSample.links };
  const observations = { ip: { ok: true, data: { status: { state: 'connected' }, current } } };
  assert.equal(linkStatus(link, scenario, observations, state, now), 'healthy');
  current.links['site-2-fiber-backhaul'].loss_ratio = 0.02;
  assert.equal(linkStatus(link, scenario, observations, state, now), 'degraded');
  assert.equal(linkStatus(link, scenario, observations, state, now + 10001), 'unknown');
  delete current.links['site-2-fiber-backhaul'];
  assert.equal(linkStatus(link, scenario, observations, state, now), 'unknown');
  assert.equal(linkStatus(topology.links.find((item) => item.id === 'site-2-interconnect'), scenario, observations, state, now), 'unknown');
  assert.equal(activeLink(link, state), true);
  assert.equal(activeLink(topology.links.find((item) => item.id === 'site-2-microwave-backhaul'), state), false);
});

test('map shows each selected simulated fault and its restoration', () => {
  const now = 100000;
  const lab = new TransportLab(() => now);
  for (const link of topology.links.filter((item) => item.domain)) {
    for (const [condition, expected] of [['degraded', 'degraded'], ['unavailable', 'degraded'], ['healthy', 'healthy']]) {
      lab.setLinkCondition(link.id, condition);
      const state = lab.snapshot();
      const scenario = state.domainSample.scenario;
      const observations = Object.fromEntries(['optical', 'microwave', 'ip'].map((domain) => [domain, {
        ok: true, data: { status: { state: 'connected' }, current: {
          at: now, scenario, metrics: state.domainSample.metrics[domain], links: state.domainSample.links,
        } },
      }]));
      assert.equal(linkStatus(link, scenario, observations, state, now), expected, `${link.id}: ${condition}`);
    }
  }
});

test('map status uses fresh matching link measurements and preserves unknown', () => {
  const now = 100000;
  const scenario = { name: 'normal', revision: 1 };
  const result = (metrics) => ({ ok: true, data: { status: { state: 'connected' }, current: { at: now, scenario, metrics } } });
  const observations = {
    optical: result({ received_power_dbm: -22 }),
    microwave: result({ capacity_mbps: 99 }),
    ip: result({ loss_ratio: 0.9 }),
  };
  const optical = topology.links.find((link) => link.id === 'optical-fronthaul');
  const microwave = topology.links.find((link) => link.id === 'microwave-backhaul');
  const fiber = topology.links.find((link) => link.id === 'fiber-backhaul');
  const simulation = { route: 'A', revision: 1, paused: false, fresh: true,
    measurements: { A: { available: true, loss: 0.001, delayMs: 16, utilization: 0.3 }, B: { available: true, loss: 0.001, delayMs: 16, utilization: 0.3 } } };
  assert.equal(activeLink(fiber, simulation), true);
  assert.equal(activeLink(microwave, simulation), false);
  assert.equal(linkStatus(optical, scenario, observations, simulation, now), 'healthy');
  observations.optical.data.current.metrics.received_power_dbm = -22.1;
  assert.equal(linkStatus(optical, scenario, observations, simulation, now), 'degraded');
  assert.equal(linkStatus(microwave, scenario, observations, simulation, now), 'degraded');
  observations.microwave.data.current.metrics.capacity_mbps = 100;
  assert.equal(linkStatus(microwave, scenario, observations, simulation, now), 'healthy');
  assert.equal(linkStatus(fiber, scenario, observations, simulation, now), 'healthy');
  simulation.measurements.A.loss = 0.02;
  assert.equal(linkStatus(fiber, scenario, observations, simulation, now), 'degraded');
  simulation.route = 'B';
  assert.equal(activeLink(microwave, simulation), true);
  assert.equal(linkStatus(optical, scenario, observations, simulation, now + 10001), 'unknown');
  assert.equal(linkStatus(optical, scenario, observations, simulation, now - 1), 'unknown');
  assert.equal(linkStatus(optical, { ...scenario, revision: 2 }, observations, simulation, now), 'unknown');
  observations.optical.data.status.state = 'error';
  assert.equal(linkStatus(optical, scenario, observations, simulation, now), 'unknown');
  observations.optical.data.status.state = 'connected';
  delete observations.optical.data.current.metrics.received_power_dbm;
  assert.equal(linkStatus(optical, scenario, observations, simulation, now), 'unknown');
  simulation.paused = true;
  assert.equal(linkStatus(fiber, scenario, observations, simulation, now), 'unknown');
});

test('each domain uses its actual node and distinct subject', () => {
  const metrics = observation('microwave', 'normal', 100000);
  const result = samples('microwave', metrics, 'worker-2', 100000);
  assert.ok(result.every((s) => s.node_id === 'worker-2' && s.subject === 'link:microwave-backhaul' && s.timestamp_unix === 100));
  assert.notEqual(result[0].event_id, result[1].event_id);
  assert.notEqual(result[0].event_id, samples('microwave', metrics, 'worker-2', 100000, 1)[0].event_id);
});

test('collectors do not republish a paused or stale shared sample', async () => {
  let now = 100000;
  const lab = new TransportLab(() => now);
  let published = 0;
  const service = createDistributedService({
    domain: 'ip', node: 'node-1', pod: 'pod-1', clock: () => now,
    agent: { request: async () => { published++; return new Response('{}'); } },
    scenarioURL: 'http://example.test', fetcher: async () => {
      const state = lab.snapshot();
      return new Response(JSON.stringify({ name: state.scenario, revision: state.revision, paused: state.paused, sample: state.domainSample }));
    },
  });
  await service.collect();
  assert.equal(published, 11);
  await service.collect();
  assert.equal(published, 11);
  lab.setPaused(true);
  now += 11000;
  await service.collect();
  assert.equal(published, 11);
  lab.setPaused(false);
  await service.collect();
  assert.equal(published, 22);
  now += 11000;
  await service.collect();
  assert.equal(published, 22);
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

test('all physical links reach their domain agents and Prometheus with distinct identities', async (t) => {
  const lab = new TransportLab(() => 100000);
  const state = lab.snapshot();
  for (const domain of ['optical', 'microwave', 'ip']) {
    const sent = [];
    const service = createDistributedService({
      domain, node: 'worker-1', pod: `${domain}-pod`, clock: () => 100000,
      agent: { request: async (_path, options) => { sent.push(JSON.parse(options.body)); return new Response('{}'); } },
      scenarioURL: 'http://example.test', fetcher: async () => new Response(JSON.stringify({
        name: state.scenario, revision: state.revision, paused: state.paused, sample: state.domainSample,
      })),
    });
    await service.collect();
    service.server.listen(0, '127.0.0.1');
    await once(service.server, 'listening');
    t.after(() => service.server.close());
    const base = `http://127.0.0.1:${service.server.address().port}`;
    const current = (await (await fetch(`${base}/observation`)).json()).current;
    const text = await (await fetch(`${base}/metrics`)).text();
    for (const link of topology.links.filter((item) => item.domain === domain)) {
      assert.deepEqual(current.links[link.id], state.domainSample.links[link.id]);
      for (const [key, value] of Object.entries(current.links[link.id])) {
        assert.ok(sent.some((row) => row.subject === `link:${link.id}` && row.metric_type === `link_${key}` && row.value === value));
        assert.ok(text.includes(`transport_link_${key}{domain="${domain}",node="worker-1",pod="${domain}-pod",provenance="synthetic",site="${link.site}",link="${link.id}"} ${value}`));
      }
    }
  }
});

test('link faults flow through collectors and omit unavailable backhaul probe data', async (t) => {
  let now = 100000;
  const lab = new TransportLab(() => now);
  for (const [domain, id] of [['optical', 'site-2-optical-fronthaul'], ['microwave', 'microwave-backhaul'], ['ip', 'site-2-fiber-backhaul']]) {
    const sent = [];
    const service = createDistributedService({
      domain, node: 'worker-1', pod: `${domain}-pod`, clock: () => now,
      agent: { request: async (_path, options) => { sent.push(JSON.parse(options.body)); return new Response('{}'); } },
      scenarioURL: 'http://example.test', fetcher: async () => {
        const state = lab.snapshot();
        return new Response(JSON.stringify({ name: state.scenario, revision: state.revision, paused: state.paused, sample: state.domainSample }));
      },
    });
    lab.setLinkCondition(id, 'unavailable');
    await service.collect();
    service.server.listen(0, '127.0.0.1');
    await once(service.server, 'listening');
    t.after(() => service.server.close());
    const base = `http://127.0.0.1:${service.server.address().port}`;
    const current = await (await fetch(`${base}/observation`)).json();
    assert.equal(current.status.state, 'connected');
    assert.equal(current.current.links[id].available, 0);
    assert.ok(sent.some((row) => row.subject === `link:${id}` && row.metric_type === 'link_available' && row.value === 0));
    const text = await (await fetch(`${base}/metrics`)).text();
    assert.match(text, new RegExp(`transport_link_available\\{[^}]*link="${id}"\\} 0`));
    if (domain !== 'optical') {
      assert.ok(!sent.some((row) => row.subject === `link:${id}` && row.metric_type === 'link_loss_ratio'));
      assert.doesNotMatch(text, new RegExp(`transport_link_loss_ratio\\{[^}]*link="${id}"\\}`));
    }
    lab.setLinkCondition(id, 'healthy');
    now += 2000;
  }
});

test('collector rejects an incomplete per-link observation instead of publishing it', async (t) => {
  const lab = new TransportLab(() => 100000);
  const state = lab.snapshot();
  delete state.domainSample.links['site-2-fiber-backhaul'];
  let published = 0;
  const service = createDistributedService({
    domain: 'ip', node: 'worker-1', pod: 'pod-1', clock: () => 100000,
    agent: { request: async () => { published++; return new Response('{}'); } },
    scenarioURL: 'http://example.test', fetcher: async () => new Response(JSON.stringify({
      name: state.scenario, revision: state.revision, paused: false, sample: state.domainSample,
    })),
  });
  await service.collect();
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => service.server.close());
  const result = await (await fetch(`http://127.0.0.1:${service.server.address().port}/observation`)).json();
  assert.equal(result.status.state, 'error');
  assert.match(result.status.error, /Invalid or stale/);
  assert.equal(published, 0);
});

test('collector publishes its domain samples and rejects a different agent owner', async () => {
  const sent = [];
  const lab = new TransportLab(() => 100000);
  lab.setScenario('shared-fault');
  const state = lab.snapshot();
  const agent = {
    request: async (path, options) => {
      if (path === '/ingest-sample') { sent.push(JSON.parse(options.body)); return new Response('{}'); }
      if (path === '/state') return new Response(JSON.stringify({ owner: 'other-node' }));
      return new Response('[]');
    },
  };
  const service = createDistributedService({
    domain: 'microwave', node: 'node-1', pod: 'pod-1', agent, clock: () => 100000,
    scenarioURL: 'http://example.test', fetcher: async () => new Response(JSON.stringify({ name: state.scenario, revision: state.revision, paused: state.paused, sample: state.domainSample })),
  });
  await service.collect();
  assert.equal(sent.length, 26);
  assert.ok(sent.every((row) => row.node_id === 'node-1'));
  assert.ok(sent.some((row) => row.subject === 'link:site-2-microwave-backhaul' && row.metric_type === 'link_capacity_mbps'));
  assert.equal(sent.find((row) => row.metric_type === 'microwave_ip_loss_ratio').value, state.measurements.B.loss);
  assert.equal(sent.find((row) => row.metric_type === 'microwave_control_wave').value, state.domainSample.metrics.ip.control_wave);
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  try {
    const base = `http://127.0.0.1:${service.server.address().port}`;
    const observation = await (await fetch(`${base}/observation`)).json();
    assert.equal(observation.current.scenario.revision, state.revision);
    assert.equal(observation.current.metrics.capacity_mbps, state.domainSample.metrics.microwave.capacity_mbps);
    assert.equal(observation.current.pod, 'pod-1');
    assert.equal(observation.status.state, 'connected');
    const insights = await fetch(`${base}/insights`);
    assert.equal(insights.status, 502);
    assert.match((await insights.json()).error, /owner mismatch/);
  } finally { service.server.close(); }
});

test('microwave RF telemetry follows faults, remains link-specific, and disappears when stale or unavailable', async (t) => {
  let now = 100000;
  const lab = new TransportLab(() => now);
  const sent = [];
  const service = createDistributedService({
    domain: 'microwave', node: 'worker-1', pod: 'microwave-pod', clock: () => now,
    agent: { request: async (_path, options) => { sent.push(JSON.parse(options.body)); return new Response('{}'); } },
    scenarioURL: 'http://example.test', fetcher: async () => {
      const state = lab.snapshot();
      return new Response(JSON.stringify({ name: state.scenario, revision: state.revision, paused: state.paused, sample: state.domainSample }));
    },
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => service.server.close());
  const base = `http://127.0.0.1:${service.server.address().port}`;
  const scrape = async () => (await fetch(`${base}/metrics`)).text();
  const fields = {
    rx_power_dbm: 'dBm', tx_power_dbm: 'dBm', attenuation_db: 'dB',
    mse_db: 'dB', modulation_bits_per_symbol: 'bits/symbol',
  };
  await service.collect();
  const healthy = structuredClone(lab.snapshot().domainSample.links);
  const initialRoute = lab.snapshot().route;
  let text = await scrape();
  for (const [field, unit] of Object.entries(fields)) {
    for (const id of ['microwave-backhaul', 'site-2-microwave-backhaul']) {
      const sample = sent.find((item) => item.subject === `link:${id}` && item.metric_type === `link_${field}`);
      assert.equal(sample.unit, unit);
      assert.equal(sample.value, healthy[id][field]);
      assert.match(text, new RegExp(`transport_link_${field}\\{[^}]*provenance="synthetic"[^}]*link="${id}"\\}`));
    }
  }
  lab.setLinkCondition('microwave-backhaul', 'degraded');
  now += 2000;
  lab.tick();
  await service.collect();
  const impaired = lab.snapshot().domainSample.links;
  assert.ok(impaired['microwave-backhaul'].rx_power_dbm < healthy['microwave-backhaul'].rx_power_dbm);
  assert.ok(impaired['microwave-backhaul'].attenuation_db > healthy['microwave-backhaul'].attenuation_db);
  assert.ok(impaired['microwave-backhaul'].mse_db > healthy['microwave-backhaul'].mse_db);
  assert.ok(impaired['microwave-backhaul'].modulation_bits_per_symbol < healthy['microwave-backhaul'].modulation_bits_per_symbol);
  assert.equal(impaired['site-2-microwave-backhaul'].modulation_bits_per_symbol, healthy['site-2-microwave-backhaul'].modulation_bits_per_symbol);
  assert.equal(lab.snapshot().route, initialRoute);
  lab.setLinkCondition('microwave-backhaul', 'healthy');
  await service.collect();
  assert.equal(lab.snapshot().domainSample.links['microwave-backhaul'].modulation_bits_per_symbol, 8);
  lab.setLinkCondition('microwave-backhaul', 'unavailable');
  await service.collect();
  text = await scrape();
  for (const field of Object.keys(fields)) {
    assert.doesNotMatch(text, new RegExp(`transport_link_${field}\\{[^}]*link="microwave-backhaul"\\}`));
    assert.match(text, new RegExp(`transport_link_${field}\\{[^}]*link="site-2-microwave-backhaul"\\}`));
  }
  now += 10001;
  text = await scrape();
  assert.match(text, /transport_observation_fresh\{[^}]+\} 0/);
  assert.doesNotMatch(text, /transport_link_rx_power_dbm\{/);
});

test('collector rejects missing or invalid microwave RF data without publishing it', async (t) => {
  const lab = new TransportLab(() => 100000);
  const state = lab.snapshot();
  let sent = 0;
  const service = createDistributedService({
    domain: 'microwave', node: 'worker-1', pod: 'pod-1', clock: () => 100000,
    agent: { request: async () => { sent++; return new Response('{}'); } },
    scenarioURL: 'http://example.test', fetcher: async () => new Response(JSON.stringify({
      name: state.scenario, revision: state.revision, paused: false, sample: state.domainSample,
    })),
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => service.server.close());
  const base = `http://127.0.0.1:${service.server.address().port}`;
  delete state.domainSample.links['microwave-backhaul'].mse_db;
  await service.collect();
  let observation = await (await fetch(`${base}/observation`)).json();
  assert.equal(observation.status.state, 'error');
  assert.equal(sent, 0);
  state.domainSample.links['microwave-backhaul'].mse_db = -25;
  state.domainSample.links['microwave-backhaul'].modulation_bits_per_symbol = 5;
  await service.collect();
  observation = await (await fetch(`${base}/observation`)).json();
  assert.equal(observation.status.state, 'error');
  assert.equal(sent, 0);
});

test('Prometheus exposes synthetic values only while observations are fresh', async () => {
  let now = 100000;
  let agentHealthy = true;
  const lab = new TransportLab(() => now);
  const service = createDistributedService({
    domain: 'microwave', node: 'node-1', pod: 'pod-1', clock: () => now,
    agent: { request: async () => { if (!agentHealthy) throw new Error('agent offline'); return new Response('{}'); } },
    scenarioURL: 'http://example.test', fetcher: async () => {
      const state = lab.snapshot();
      return new Response(JSON.stringify({ name: state.scenario, revision: state.revision, paused: state.paused, sample: state.domainSample }));
    },
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  const base = `http://127.0.0.1:${service.server.address().port}`;
  try {
    let response = await fetch(`${base}/metrics`);
    assert.match(response.headers.get('content-type'), /text\/plain/);
    let text = await response.text();
    assert.match(text, /transport_observation_fresh\{[^}]+\} 0/);
    assert.doesNotMatch(text, /transport_microwave_capacity_mbps\{/);
    await service.collect();
    text = await (await fetch(`${base}/metrics`)).text();
    assert.match(text, /transport_observation_fresh\{[^}]+\} 1/);
    assert.match(text, /transport_microwave_capacity_mbps\{domain="microwave",node="node-1",pod="pod-1",provenance="synthetic"\} /);
    assert.match(text, /transport_link_capacity_mbps\{[^}]*site="site-2",link="site-2-microwave-backhaul"\}/);
    now += 10001;
    text = await (await fetch(`${base}/metrics`)).text();
    assert.match(text, /transport_observation_fresh\{[^}]+\} 0/);
    assert.doesNotMatch(text, /transport_microwave_capacity_mbps\{/);
    assert.doesNotMatch(text, /transport_link_capacity_mbps\{/);
    agentHealthy = false;
    lab.tick();
    await service.collect();
    text = await (await fetch(`${base}/metrics`)).text();
    assert.match(text, /transport_agent_publish_success\{[^}]+\} 0/);
    assert.match(text, /transport_observation_fresh\{[^}]+\} 1/);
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
  assert.equal((await (await fetch(`${base}/api/state`)).json()).scenario, 'shared-fault');
  const response = await fetch(`${base}/api/scenario`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scenario: 'degraded' }),
  });
  assert.equal(response.status, 200);
  const simulation = await (await fetch(`${base}/api/state`)).json();
  const shared = await (await fetch(`${base}/api/domain-scenario`)).json();
  assert.equal(shared.name, simulation.scenario);
  assert.equal(shared.revision, simulation.revision);
  assert.deepEqual(shared.sample, simulation.domainSample);
  assert.equal(shared.sample.metrics.ip.loss_ratio, simulation.measurements[simulation.route].loss);
});

test('IP collector follows the shared active path through a trial and rollback', async (t) => {
  let now = 100000;
  const lab = new TransportLab(() => now);
  const dashboard = createLabServer({ lab, distributedURLs: { optical: 'http://unused', microwave: 'http://unused', ip: 'http://unused' } });
  dashboard.listen(0, '127.0.0.1');
  await once(dashboard, 'listening');
  t.after(() => dashboard.close());
  const base = `http://127.0.0.1:${dashboard.address().port}`;
  const service = createDistributedService({
    domain: 'ip', node: 'node-1', pod: 'pod-1', clock: () => now,
    agent: { request: async () => new Response('{}') },
    scenarioURL: `${base}/api/domain-scenario`,
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => service.server.close());
  const observationURL = `http://127.0.0.1:${service.server.address().port}/observation`;
  const post = (path, body = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('/api/scenario', { scenario: 'ip-fault' })).status, 200);
  await service.collect();
  let current = (await (await fetch(observationURL)).json()).current;
  assert.equal(current.route, 'A');
  assert.equal(current.metrics.loss_ratio, lab.snapshot().measurements.A.loss);
  assert.equal((await post('/api/apply')).status, 200);
  await service.collect();
  current = (await (await fetch(observationURL)).json()).current;
  assert.equal(current.route, 'B');
  assert.equal(current.metrics.loss_ratio, lab.snapshot().measurements.B.loss);
  assert.equal(current.scenario.revision, lab.snapshot().revision);
  for (let i = 0; i < 3; i++) { now += 2000; lab.tick(); }
  await service.collect();
  current = (await (await fetch(observationURL)).json()).current;
  assert.equal(lab.snapshot().route, 'A');
  assert.equal(current.route, 'A');
  assert.equal(current.scenario.revision, lab.snapshot().revision);
  assert.equal(current.metrics.loss_ratio, lab.snapshot().measurements.A.loss);
});

test('microwave fault shares path B IP and control with the same agent before an approved rollback trial', async (t) => {
  let now = 100000;
  const lab = new TransportLab(() => now);
  const dashboard = createLabServer({ lab, distributedURLs: { optical: 'http://unused', microwave: 'http://unused', ip: 'http://unused' } });
  dashboard.listen(0, '127.0.0.1');
  await once(dashboard, 'listening');
  t.after(() => dashboard.close());
  const base = `http://127.0.0.1:${dashboard.address().port}`;
  const sent = [];
  const service = createDistributedService({
    domain: 'microwave', node: 'worker-2', pod: 'pod-1', clock: () => now,
    agent: { request: async (_path, options) => { sent.push(JSON.parse(options.body)); return new Response('{}'); } },
    scenarioURL: `${base}/api/domain-scenario`,
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => service.server.close());
  const post = (path, body = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  await service.collect();
  const normal = Object.fromEntries(sent.map((s) => [s.metric_type, s.value]));
  assert.equal((await post('/api/scenario', { scenario: 'shared-fault' })).status, 200);
  await service.collect();
  const fault = Object.fromEntries(sent.slice(4).map((s) => [s.metric_type, s.value]));
  assert.ok(sent.every((s) => s.node_id === 'worker-2'));
  assert.ok(fault.microwave_capacity_mbps < normal.microwave_capacity_mbps);
  assert.ok(fault.microwave_ip_loss_ratio > normal.microwave_ip_loss_ratio);
  assert.equal(fault.microwave_control_wave, normal.microwave_control_wave);
  assert.equal(fault.microwave_ip_loss_ratio, lab.snapshot().measurements.B.loss);
  assert.equal(lab.snapshot().route, 'A');

  assert.equal((await post('/api/scenario', { scenario: 'rollback' })).status, 200);
  assert.equal(lab.snapshot().recommendation.eligible, true);
  assert.equal(lab.snapshot().route, 'A');
  assert.equal((await post('/api/apply')).status, 200);
  assert.equal(lab.snapshot().route, 'B');
  await service.collect();
  for (let i = 0; i < 3; i++) { now += 2000; lab.tick(); await service.collect(); }
  assert.equal(lab.snapshot().route, 'A');
  assert.match(lab.snapshot().events[0].message, /Rolled back/);
  assert.equal((await (await fetch(`http://127.0.0.1:${service.server.address().port}/observation`)).json()).current.scenario.revision, lab.snapshot().revision);

  assert.equal((await post('/api/scenario', { scenario: 'backup-unavailable' })).status, 200);
  const before = sent.length;
  await service.collect();
  assert.deepEqual(sent.slice(before).filter((s) => s.metric_type.startsWith('microwave_')).map((s) => s.metric_type).sort(), ['microwave_capacity_mbps', 'microwave_signal_dbm']);
  assert.ok(!sent.slice(before).some((s) => s.subject === 'link:microwave-backhaul' && s.metric_type === 'link_loss_ratio'));
  const metrics = await (await fetch(`http://127.0.0.1:${service.server.address().port}/metrics`)).text();
  assert.doesNotMatch(metrics, /transport_microwave_ip_loss_ratio\{/);
});
