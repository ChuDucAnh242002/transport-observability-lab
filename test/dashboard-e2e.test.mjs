import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { AgentBridge } from '../src/di-agent.mjs';
import { createDistributedService } from '../src/distributed-service.mjs';
import { TransportLab } from '../src/simulator.mjs';
import { createLabServer } from '../src/server.mjs';

async function startDashboard(t, options = {}) {
  let now = 100000;
  const lab = new TransportLab(() => now);
  const server = createLabServer({ lab, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const base = `http://127.0.0.1:${server.address().port}`;
  const getState = async () => {
    const response = await fetch(`${base}/api/state`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const post = async (path, value) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const nextSample = () => {
    now += 2000;
    lab.tick();
  };
  return { base, getState, post, nextSample, clock: () => now };
}

test('dashboard API carries a fiber fault through failover, recovery and return switch', async (t) => {
  const { base, getState, post, nextSample } = await startDashboard(t);

  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  let state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');

  state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 1);
  assert.equal(state.domainSample.links['fiber-backhaul'].available, 1);

  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 2);

  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.sites['site-1'].workflow.proposal.to, 'B');
  assert.equal(state.services[0].links[2], 'microwave-backhaul');

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'B');
    assert.equal(state.sites['site-1'].workflow.status, sample === 2 ? 'completed' : 'verifying');
  }
  assert.match(state.sites['site-1'].workflow.reason, /Kept simulated route B/);

  state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'healthy' });
  assert.equal(state.sites['site-1'].route, 'B');
  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'B');
  }

  state = await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'degraded' });
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.samples, 1);
  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.services[0].links[2], 'fiber-backhaul');

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'A');
    assert.equal(state.sites['site-1'].workflow.status, sample === 2 ? 'completed' : 'verifying');
  }
  assert.match(state.sites['site-1'].workflow.reason, /Kept simulated route A/);
});

test('dashboard blocks a route switch when the microwave backup is unavailable', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'unavailable' });
  let state = await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 1);

  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'blocked');
  assert.equal(state.sites['site-1'].measurements.B.available, false);
  assert.match(state.sites['site-1'].workflow.reason, /Path B is unavailable or degraded/);

  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'blocked');
});

test('dashboard reports a fronthaul-only service violation without switching backhaul', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  let state = await post('/api/link-condition', { id: 'optical-fronthaul', condition: 'unavailable' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.services[0].status, 'violation');

  nextSample();
  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'monitoring');
  assert.equal(state.services[0].status, 'violation');
});

test('dashboard rolls back a failed route trial and does not retry the same fault', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  let state = await post('/api/scenario', { scenario: 'rollback' });
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.samples, 1);

  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, sample === 2 ? 'A' : 'B');
    assert.equal(state.sites['site-1'].workflow.status, sample === 2 ? 'rolled-back' : 'verifying');
  }

  const rollback = state.events.find((event) => event.site === 'site-1' && event.message.startsWith('Rolled back:'));
  assert.ok(rollback);
  assert.equal(rollback.samples, 3);
  assert.ok(rollback.observed.loss > rollback.baseline.loss);

  nextSample();
  nextSample();
  nextSample();
  state = await getState();
  assert.equal(state.sites['site-1'].route, 'A');
  assert.equal(state.sites['site-1'].workflow.status, 'rolled-back');
});

test('dashboard tracks concurrent site failovers and verification independently', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  let state = await post('/api/link-condition', { id: 'site-2-fiber-backhaul', condition: 'degraded' });
  for (const siteId of ['site-1', 'site-2']) {
    assert.equal(state.sites[siteId].route, 'A');
    assert.equal(state.sites[siteId].workflow.samples, 1);
    assert.equal(state.sites[siteId].workflow.site, siteId);
  }

  nextSample();
  nextSample();
  state = await getState();
  for (const siteId of ['site-1', 'site-2']) {
    assert.equal(state.sites[siteId].route, 'B');
    assert.equal(state.sites[siteId].workflow.status, 'verifying');
  }
  assert.equal(state.services[0].links[2], 'microwave-backhaul');
  assert.equal(state.services[1].links[2], 'site-2-microwave-backhaul');

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    for (const siteId of ['site-1', 'site-2']) {
      assert.equal(state.sites[siteId].route, 'B');
      assert.equal(state.sites[siteId].workflow.status, sample === 2 ? 'completed' : 'verifying');
    }
  }
  assert.match(state.sites['site-1'].workflow.reason, /Kept simulated route B/);
  assert.match(state.sites['site-2'].workflow.reason, /Kept simulated route B/);

  const outcomes = state.events.filter((event) => event.message.startsWith('Kept simulated route B'));
  assert.deepEqual(outcomes.map((event) => event.site).sort(), ['site-1', 'site-2']);
});

test('dashboard isolates a blocked site while the other site completes failover', async (t) => {
  const { getState, post, nextSample } = await startDashboard(t);

  await post('/api/link-condition', { id: 'site-2-microwave-backhaul', condition: 'unavailable' });
  await post('/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  await post('/api/link-condition', { id: 'site-2-fiber-backhaul', condition: 'degraded' });

  nextSample();
  nextSample();
  let state = await getState();
  assert.equal(state.sites['site-1'].route, 'B');
  assert.equal(state.sites['site-1'].workflow.status, 'verifying');
  assert.equal(state.sites['site-2'].route, 'A');
  assert.equal(state.sites['site-2'].workflow.status, 'blocked');
  assert.match(state.sites['site-2'].workflow.reason, /Path B is unavailable or degraded/);

  for (let sample = 0; sample < 3; sample++) {
    nextSample();
    state = await getState();
    assert.equal(state.sites['site-1'].route, 'B');
    assert.equal(state.sites['site-1'].workflow.status, sample === 2 ? 'completed' : 'verifying');
    assert.equal(state.sites['site-2'].route, 'A');
    assert.equal(state.sites['site-2'].workflow.status, 'blocked');
  }

  assert.equal(state.services[0].links[2], 'microwave-backhaul');
  assert.equal(state.services[1].links[2], 'site-2-fiber-backhaul');
  const outcomes = state.events.filter((event) => event.message.startsWith('Kept simulated route B'));
  assert.deepEqual(outcomes.map((event) => event.site), ['site-1']);
});

test('dashboard observations reach domain agents and Prometheus scrape endpoints', async (t) => {
  const distributedURLs = {};
  const dashboard = await startDashboard(t, { distributedURLs });
  const agents = {};
  const services = {};
  const domains = ['optical', 'microwave', 'ip'];
  const domainLinks = {
    optical: ['optical-fronthaul', 'optical-fronthaul-2', 'site-2-optical-fronthaul'],
    microwave: ['microwave-backhaul', 'site-2-microwave-backhaul'],
    ip: ['fiber-backhaul', 'site-2-fiber-backhaul'],
  };
  const primaryMetric = {
    optical: ['transport_optical_received_power_dbm', 'received_power_dbm'],
    microwave: ['transport_microwave_capacity_mbps', 'capacity_mbps'],
    ip: ['transport_ip_loss_ratio', 'loss_ratio'],
  };

  for (const domain of domains) {
    const node = `${domain}-node`;
    const received = [];
    let acceptingSamples = true;
    const agentServer = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/ingest-sample') {
        let body = '';
        for await (const chunk of req) body += chunk;
        if (!acceptingSamples) {
          res.writeHead(503);
          res.end('agent offline');
          return;
        }
        received.push(JSON.parse(body));
        res.writeHead(202);
        res.end();
      } else if (req.method === 'GET' && req.url === '/state') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          owner: node,
          properties: [...new Set(received.map((sample) => sample.subject))].map((subject) => ({ subject })),
          relationships: [],
        }));
      } else if (req.method === 'GET' && req.url === '/candidates?status=all') {
        res.setHeader('content-type', 'application/json');
        res.end('[]');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    agentServer.listen(0, '127.0.0.1');
    await once(agentServer, 'listening');
    t.after(() => agentServer.close());
    agents[domain] = {
      received,
      stopAcceptingSamples() { acceptingSamples = false; },
      node,
    };

    const agent = new AgentBridge(`http://127.0.0.1:${agentServer.address().port}`, node);
    const service = createDistributedService({
      domain,
      node,
      pod: `${domain}-pod`,
      agent,
      clock: dashboard.clock,
      scenarioURL: `${dashboard.base}/api/domain-scenario`,
    });
    service.server.listen(0, '127.0.0.1');
    await once(service.server, 'listening');
    t.after(() => service.server.close());
    services[domain] = service;
    distributedURLs[domain] = `http://127.0.0.1:${service.server.address().port}`;
  }

  const collectAll = async () => {
    for (const domain of domains) await services[domain].collect();
  };
  const getObservations = async () => {
    const response = await fetch(`${dashboard.base}/api/distributed-domains`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const scrape = async (domain) => {
    const response = await fetch(`${distributedURLs[domain]}/metrics`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/plain/);
    return response.text();
  };
  const metricValue = (text, name, labels) => {
    const line = text.split('\n').find((candidate) =>
      candidate.startsWith(`${name}{`) && labels.every((label) => candidate.includes(label)));
    assert.ok(line, `missing ${name} with labels ${labels.join(', ')}`);
    return Number(line.slice(line.lastIndexOf('}') + 1).trim());
  };

  await collectAll();
  let state = await dashboard.getState();
  let observations = await getObservations();
  for (const domain of domains) {
    assert.equal(observations[domain].ok, true);
    assert.equal(observations[domain].data.status.state, 'connected');
    assert.equal(observations[domain].data.current.node, agents[domain].node);
    assert.equal(observations[domain].data.current.pod, `${domain}-pod`);
    assert.equal(observations[domain].data.current.provenance, 'synthetic');
    assert.equal(observations[domain].data.current.scenario.revision, state.revision);
    assert.ok(agents[domain].received.length > 0);

    const text = await scrape(domain);
    const [metricName, metricKey] = primaryMetric[domain];
    const labels = [
      `domain="${domain}"`,
      `node="${agents[domain].node}"`,
      `pod="${domain}-pod"`,
      'provenance="synthetic"',
    ];
    assert.equal(metricValue(text, metricName, labels), observations[domain].data.current.metrics[metricKey]);
    assert.equal(metricValue(text, 'transport_observation_fresh', labels), 1);
    assert.equal(metricValue(text, 'transport_agent_publish_success', labels), 1);

    for (const linkId of domainLinks[domain]) {
      const sample = agents[domain].received.find((item) =>
        item.subject === `link:${linkId}` && item.metric_type === 'link_available');
      assert.ok(sample, `${domain} agent did not receive ${linkId} availability`);
      assert.equal(sample.node_id, agents[domain].node);
      assert.equal(sample.unit, 'boolean');
      assert.ok(sample.event_id);

      const site = linkId.startsWith('site-2-') ? 'site-2' : 'site-1';
      assert.equal(metricValue(text, 'transport_link_available', [
        ...labels,
        `site="${site}"`,
        `link="${linkId}"`,
      ]), observations[domain].data.current.links[linkId].available);
    }
  }

  const insightsResponse = await fetch(`${dashboard.base}/api/distributed-insights`);
  assert.equal(insightsResponse.status, 200);
  const insights = await insightsResponse.json();
  for (const domain of domains) {
    assert.equal(insights[domain].ok, true);
    assert.equal(insights[domain].data.node, agents[domain].node);
  }

  await dashboard.post('/api/link-condition', { id: 'optical-fronthaul', condition: 'degraded' });
  dashboard.nextSample();
  state = await dashboard.getState();
  await collectAll();
  observations = await getObservations();
  const opticalText = await scrape('optical');
  assert.equal(observations.optical.data.current.scenario.revision, state.revision);
  assert.ok(observations.optical.data.current.metrics.received_power_dbm < -22);
  assert.equal(metricValue(opticalText, 'transport_link_received_power_dbm', [
    'domain="optical"',
    `node="${agents.optical.node}"`,
    'link="optical-fronthaul"',
  ]), state.domainSample.links['optical-fronthaul'].received_power_dbm);
  assert.ok(agents.optical.received.some((sample) =>
    sample.subject === 'link:optical-fronthaul' &&
    sample.metric_type === 'link_received_power_dbm' &&
    sample.value === state.domainSample.links['optical-fronthaul'].received_power_dbm));

  agents.ip.stopAcceptingSamples();
  dashboard.nextSample();
  await collectAll();
  observations = await getObservations();
  assert.equal(observations.optical.data.status.state, 'connected');
  assert.equal(observations.microwave.data.status.state, 'connected');
  assert.equal(observations.ip.data.status.state, 'error');
  const failedIpText = await scrape('ip');
  const ipLabels = [
    'domain="ip"',
    `node="${agents.ip.node}"`,
    'pod="ip-pod"',
    'provenance="synthetic"',
  ];
  assert.equal(metricValue(failedIpText, 'transport_observation_fresh', ipLabels), 1);
  assert.equal(metricValue(failedIpText, 'transport_agent_publish_success', ipLabels), 0);
});
