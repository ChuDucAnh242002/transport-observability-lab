import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { foundryFromEnv } from '../src/foundry.mjs';
import { TransportLab } from '../src/simulator.mjs';
import { createLabServer } from '../src/server.mjs';

const config = {
  AZURE_FOUNDRY_ENDPOINT: 'https://example.openai.azure.com',
  AZURE_FOUNDRY_DEPLOYMENT: 'test-model',
  AZURE_FOUNDRY_API_KEY: 'test-key',
};
const completion = (message, finish_reason) => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message }, finish_reason }] }), { status: 200 });
const tool = (name, id = 'call-1', args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });

function fixture() {
  let now = 100000;
  const lab = new TransportLab(() => now);
  lab.setScenario('degraded');
  now += 2000; lab.tick();
  now += 2000; lab.tick();
  return lab;
}

test('Foundry configuration is optional and rejects unsafe or incomplete endpoints', () => {
  assert.equal(foundryFromEnv({}), null);
  assert.throws(() => foundryFromEnv({ AZURE_FOUNDRY_ENDPOINT: config.AZURE_FOUNDRY_ENDPOINT }), /requires/);
  for (const endpoint of ['http://example.openai.azure.com', 'https://example.openai.azure.com.evil.test', 'https://user@example.openai.azure.com', 'https://example.openai.azure.com:8443', 'https://example.openai.azure.com/path']) {
    assert.throws(() => foundryFromEnv({ ...config, AZURE_FOUNDRY_ENDPOINT: endpoint }), /endpoint/i);
  }
  assert.ok(foundryFromEnv({ ...config, AZURE_FOUNDRY_ENDPOINT: 'https://example.services.ai.azure.com/openai/v1/' }));
});

test('Foundry uses bounded read-only tools and sends only filtered synthetic evidence', async () => {
  const lab = fixture();
  lab.workflow.discovery = { state: 'checked', domains: {
    microwave: { candidates: [
      { from: 'microwave_signal_dbm@link:microwave-backhaul', to: 'microwave_capacity_mbps@link:microwave-backhaul', status: 'confirmed' },
      { from: 'cpu_secret@pod:private', to: 'microwave_signal_dbm@link', status: 'pending' },
    ], total: 2 },
    optical: { error: 'private upstream detail' },
    ip: { candidates: [], total: 0 },
  } };
  const requests = [];
  const foundry = foundryFromEnv(config, async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    if (requests.length === 1) return completion({ tool_calls: [tool('get_workflow_evidence'), tool('get_discovery_summary', 'call-2'), tool('get_transport_topology', 'call-3')] }, 'tool_calls');
    return completion({ content: 'Path A is degraded; the operator may review path B.' }, 'stop');
  });
  const result = await foundry.investigate(lab.snapshot().workflow);
  assert.deepEqual(result.tools, ['get_workflow_evidence', 'get_discovery_summary', 'get_transport_topology']);
  assert.match(result.explanation, /Path A/);
  assert.equal(requests[0].url, 'https://example.openai.azure.com/openai/v1/chat/completions');
  assert.equal(requests[0].options.redirect, 'error');
  assert.equal(requests[0].options.headers['api-key'], 'test-key');
  const payload = JSON.stringify(requests[1].body.messages);
  assert.match(payload, /microwave_capacity_mbps/);
  assert.doesNotMatch(payload, /cpu_secret|pod:private|private upstream detail|link:microwave/);
  assert.equal(lab.route, 'A');
});

test('Foundry refuses unsafe tool calls, missing evidence use, API errors and repeated tool loops', async () => {
  const workflow = fixture().snapshot().workflow;
  for (const call of [tool('apply_route'), tool('get_workflow_evidence', 'id', '{\"route\":\"B\"}')]) {
    const foundry = foundryFromEnv(config, async () => completion({ tool_calls: [call] }, 'tool_calls'));
    await assert.rejects(foundry.investigate(workflow), /unsupported tool/);
  }
  const noTools = foundryFromEnv(config, async () => completion({ content: 'Everything is fine.' }, 'stop'));
  await assert.rejects(noTools.investigate(workflow), /evidence-based/);
  let step = 0;
  const noEvidence = foundryFromEnv(config, async () => ++step === 1
    ? completion({ tool_calls: [tool('get_transport_topology')] }, 'tool_calls')
    : completion({ content: 'Only topology was inspected.' }, 'stop'));
  await assert.rejects(noEvidence.investigate(workflow), /evidence-based/);
  const failed = foundryFromEnv(config, async () => new Response('sensitive service error', { status: 401 }));
  await assert.rejects(failed.investigate(workflow), /HTTP 401/);
  const loops = foundryFromEnv(config, async () => completion({ tool_calls: [tool('get_workflow_evidence')] }, 'tool_calls'));
  await assert.rejects(loops.investigate(workflow), /step limit/);
});

test('AI endpoint is opt-in, guards concurrent requests and discards results after a workflow change', async (t) => {
  const lab = fixture();
  let release;
  const foundry = { investigate: () => new Promise((resolve) => { release = resolve; }) };
  const server = createLabServer({ lab, foundry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/api/workflow/ai-investigate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const id = lab.snapshot().workflow.id;
  assert.equal((await post({ id: id + 1 })).status, 409);
  const first = post({ id });
  for (let i = 0; i < 100 && !release; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(release);
  assert.equal((await post({ id })).status, 409);
  lab.workflow.approve(lab, id);
  release({ explanation: 'Old explanation', tools: ['get_workflow_evidence'] });
  const response = await first;
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /changed/);
  assert.equal(lab.route, 'B');
});

test('AI endpoint reports upstream failures without changing the route', async (t) => {
  const lab = fixture();
  const server = createLabServer({ lab, foundry: foundryFromEnv(config, async () => new Response('', { status: 503 })) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${base}/api/workflow/ai-investigate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: lab.snapshot().workflow.id }),
  });
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /HTTP 503/);
  assert.equal(lab.route, 'A');
  assert.equal(lab.snapshot().workflow.status, 'awaiting-approval');
});

test('disabled AI endpoint cannot initiate an investigation', async (t) => {
  const lab = fixture();
  const server = createLabServer({ lab });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await (await fetch(`${base}/api/state`)).json()).ai.enabled, false);
  const response = await fetch(`${base}/api/workflow/ai-investigate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: lab.snapshot().workflow.id }),
  });
  assert.equal(response.status, 503);
  assert.equal(lab.route, 'A');
});

test('AI endpoint returns an advisory explanation while leaving approval to the operator', async (t) => {
  const lab = fixture();
  let calls = 0;
  const foundry = foundryFromEnv(config, async () => ++calls === 1
    ? completion({ tool_calls: [tool('get_workflow_evidence')] }, 'tool_calls')
    : completion({ content: 'Review the measured loss and delay.' }, 'stop'));
  const server = createLabServer({ lab, foundry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const id = lab.snapshot().workflow.id;
  assert.equal(calls, 0);
  const response = await fetch(`${base}/api/workflow/ai-investigate`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.workflowId, id);
  assert.deepEqual(result.tools, ['get_workflow_evidence']);
  assert.equal(lab.route, 'A');
  assert.equal(lab.snapshot().workflow.status, 'awaiting-approval');
  lab.workflow.approve(lab, id);
  assert.equal(lab.route, 'B');
});
