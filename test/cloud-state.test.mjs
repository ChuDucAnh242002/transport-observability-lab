import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudStateResources, verifyCloudState } from '../scripts/cloud-state.mjs';

function evidence(fault = false) {
  const url = `http://127.0.0.1:${fault ? 18080 : 8080}`;
  return {
    configuredURL: url, actualURL: url,
    observation: {
      current: { pod: 'test-pod', at: 100000 },
      status: fault
        ? { state: 'error', error: 'fetch failed', lastSuccess: null }
        : { state: 'connected', error: null, lastSuccess: 100001 },
    },
    metrics: [
      'transport_observation_fresh{domain="ip"} 1',
      `transport_agent_publish_success{domain="ip"} ${fault ? 0 : 1}`,
    ].join('\n'),
    agentState: { properties: fault ? [] : [{ subject: 'link:fiber-backhaul' }] },
  };
}

test('cloud-state verdict requires the configured endpoint, freshness and real agent publication', () => {
  verifyCloudState('healthy', evidence());
  verifyCloudState('fault', evidence(true));
  verifyCloudState('recovered', evidence());
  const stale = evidence();
  stale.metrics = stale.metrics.replace('fresh{domain="ip"} 1', 'fresh{domain="ip"} 0');
  assert.throws(() => verifyCloudState('healthy', stale));
  const ignoredConfig = evidence(true);
  ignoredConfig.actualURL = 'http://127.0.0.1:8080';
  assert.throws(() => verifyCloudState('fault', ignoredConfig), /running collector/);
  const unpublished = evidence();
  unpublished.agentState.properties = [];
  assert.throws(() => verifyCloudState('recovered', unpublished), /real agent/);
  const fallback = evidence(true);
  fallback.agentState.properties = [{ subject: 'link:fiber-backhaul' }];
  assert.throws(() => verifyCloudState('fault', fallback), /fall back/);
});

test('cloud-state manifests isolate test workloads and wire collector configuration through a ConfigMap', () => {
  const { items } = cloudStateResources('test-image:isolated');
  const deployments = items.filter((item) => item.kind === 'Deployment');
  const telemetry = deployments.find((item) => item.metadata.name === 'domain-ip')
    .spec.template.spec.containers.find((item) => item.name === 'telemetry');
  assert.deepEqual(telemetry.env.find((item) => item.name === 'DI_AGENT_URL').valueFrom, {
    configMapKeyRef: { name: 'collector-config', key: 'DI_AGENT_URL' },
  });
  for (const deployment of deployments) {
    assert.equal(deployment.metadata.namespace, 'transport-cloud-state');
    assert.equal(deployment.spec.template.spec.automountServiceAccountToken, false);
    assert.ok(deployment.spec.template.spec.volumes.every((volume) => !volume.hostPath));
  }
  assert.ok(items.filter((item) => item.kind === 'Service')
    .every((item) => !item.spec.type || item.spec.type === 'ClusterIP'));
});

test('collector startup rejects a non-loopback agent configuration', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/distributed-service.mjs', import.meta.url))], {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, DOMAIN: 'ip', NODE_NAME: 'test-node', POD_UID: 'test-pod', DI_AGENT_URL: 'http://example.test:8080' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DI_AGENT_URL must be an HTTP loopback origin/);
});

test('cloud-state startup failure preserves a failed report and exits unsuccessfully', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cloud-state-report-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'report.json');
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL('../scripts/cloud-state.mjs', import.meta.url)), output,
  ], {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, PATH: directory },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cloud-state scenario failed/);
  const report = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(report.verdict, 'failed');
  assert.equal(report.cleanedUp, true);
  assert.deepEqual(report.phases, []);
  assert.ok(report.errors.some((error) => /docker.*ENOENT/.test(error)));
});
