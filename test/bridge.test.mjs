import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentBridge, validateAgentURL } from '../src/di-agent.mjs';
import { TransportLab } from '../src/simulator.mjs';

test('bridge sends typed subject metrics, including unavailable state', async () => {
  const requests = [];
  const bridge = new AgentBridge('http://127.0.0.1:8080', 'lab-node', async (url, opts) => {
    requests.push({ url, ...opts, body: JSON.parse(opts.body) });
    return new Response(null, { status: 202 });
  });
  const lab = new TransportLab(() => 100000);
  lab.setScenario('backup-unavailable');
  await bridge.publish(lab.snapshot());
  assert.equal(bridge.status.state, 'connected');
  assert.equal(requests.length, 5);
  const availability = requests.find((r) => r.body.subject === 'link:b');
  assert.equal(availability.body.metric_type, 'link_available');
  assert.equal(availability.body.value, 0);
  assert.equal(requests[0].body.node_id, 'lab-node');
  assert.deepEqual(requests[0].body.range, [0, 1]);
  assert.ok(requests.every((r) => r.redirect === 'error'));
});

test('bridge reports rejection and does not present failure as success', async () => {
  const bridge = new AgentBridge('http://localhost:8080', 'wrong-node', async () => new Response('wrong node', { status: 409 }));
  await bridge.publish(new TransportLab().snapshot());
  assert.equal(bridge.status.state, 'error');
  assert.match(bridge.status.error, /409.*wrong node/);
  assert.equal(bridge.status.lastSuccess, null);
});

test('bridge accepts loopback HTTP origins only', () => {
  for (const value of ['https://localhost:8080', 'http://example.com', 'http://localhost:8080/path', 'http://localhost@evil.test']) {
    assert.throws(() => validateAgentURL(value));
  }
  assert.equal(validateAgentURL('http://[::1]:8080'), 'http://[::1]:8080');
  assert.throws(() => new AgentBridge('http://localhost:8080', ''), /NODE_ID/);
});

test('bridge exposes agent candidates and properties without claiming discovery', async () => {
  const bridge = new AgentBridge('http://localhost:8080', 'lab', async (url) => {
    const data = url.includes('/candidates')
      ? [{ FromID: 'packet_loss_ratio@link:a', ToID: 'link_utilization@link:a' }, { FromID: 'cpu', ToID: 'memory' }]
      : { properties: [{ subject: 'link:a' }, { subject: 'pod:x' }], relationships: [], discovery: { tested: 1 } };
    return Response.json(data);
  });
  const insights = await bridge.insights();
  assert.equal(insights.properties.length, 1);
  assert.equal(insights.candidates.length, 1);
  assert.deepEqual(insights.discovery, { tested: 1 });
});
