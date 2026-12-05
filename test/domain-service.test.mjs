import test from 'node:test';
import assert from 'node:assert/strict';
import { domains, samples, createDomainService } from '../src/domain-service.mjs';

test('domain observations preserve simultaneous domains, units and node/pod identity', () => {
  const model = { ...domains(3, 100000), workMs: 34 };
  const result = samples(model, 'node-x', 'abc-123');
  assert.equal(model.provenance, 'synthetic');
  assert.equal(model.optical.role, 'fronthaul');
  assert.equal(model.microwave.role, 'IP backhaul medium');
  assert.equal(result.find((x) => x.metric_type === 'telemetry_work_ms').subject, 'pod:abc-123');
  assert.ok(result.every((x) => x.node_id === 'node-x' && x.unit && x.range));
  assert.notEqual(result[0].event_id, result[1].event_id);
});

test('collector exposes failures instead of claiming successful telemetry', async () => {
  const service = createDomainService({
    node: 'node-x', pod: 'uid', agent: { request: async () => { throw new Error('unreachable'); } },
    clock: () => 100000,
  });
  await service.collect();
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${service.server.address().port}/domains`);
    const data = await response.json();
    assert.equal(data.status.state, 'error');
    assert.match(data.status.error, /unreachable/);
    assert.equal(data.model.provenance, 'synthetic');
  } finally { service.server.close(); }
});
