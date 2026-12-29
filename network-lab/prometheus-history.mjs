import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createDistributedService } from '../src/distributed-service.mjs';
import { createLabServer } from '../src/server.mjs';
import { TransportLab } from '../src/simulator.mjs';

const execFile = promisify(execFileCallback);
const image = 'prom/prometheus:v2.54.1';

async function docker(args) {
  try {
    return (await execFile('docker', args, { timeout: 30000 })).stdout.trim();
  } catch (error) {
    throw new Error(`docker ${args.join(' ')} failed: ${error.stderr?.trim() || error.message}`, { cause: error });
  }
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitFor(description, check, timeoutMs = 18000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

test('real Prometheus stores synthetic microwave telemetry through fault, recovery and staleness', async (t) => {
  const manifest = await readFile(new URL('../deploy/monitoring.yaml', import.meta.url), 'utf8');
  assert.match(manifest, /scrape_interval: 2s/);
  assert.match(manifest, /scrape_timeout: 2s/);
  assert.match(manifest, /--storage\.tsdb\.retention\.time=7d/);
  assert.match(manifest, /--storage\.tsdb\.retention\.size=1GB/);
  await docker(['image', 'inspect', image]);

  const lab = new TransportLab();
  const dashboard = createLabServer({
    lab,
    distributedURLs: { optical: 'http://unused', microwave: 'http://unused', ip: 'http://unused' },
  });
  dashboard.listen(0, '127.0.0.1');
  await once(dashboard, 'listening');
  t.after(() => new Promise((resolve, reject) => dashboard.close((error) => error ? reject(error) : resolve())));
  const dashboardURL = `http://127.0.0.1:${dashboard.address().port}`;
  const post = async (path, body) => {
    const response = await fetch(`${dashboardURL}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, `${path} failed`);
    return response.json();
  };

  const service = createDistributedService({
    domain: 'microwave', node: 'test-node', pod: 'test-pod',
    agent: { request: async () => new Response('{}') },
    scenarioURL: `${dashboardURL}/api/domain-scenario`,
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => new Promise((resolve, reject) => service.server.close((error) => error ? reject(error) : resolve())));
  await service.collect();
  const timer = setInterval(() => { lab.tick(); void service.collect(); }, 2000);
  t.after(() => clearInterval(timer));

  const directory = await mkdtemp(join(tmpdir(), 'transport-prometheus-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'prometheus.yml');
  await writeFile(config, `global:\n  scrape_interval: 2s\n  scrape_timeout: 2s\nscrape_configs:\n  - job_name: transport-test\n    static_configs:\n      - targets: ["127.0.0.1:${service.server.address().port}"]\n`);
  const port = await freePort();
  const name = `transport-prometheus-test-${randomBytes(8).toString('hex')}`;
  await docker([
    'run', '--detach', '--rm', '--pull=never', '--network=host', '--stop-timeout=2', `--name=${name}`,
    '--memory=256m', '--cpus=0.5', '--mount', `type=bind,src=${config},dst=/etc/prometheus/prometheus.yml,readonly`,
    image, '--config.file=/etc/prometheus/prometheus.yml', '--storage.tsdb.path=/prometheus',
    '--storage.tsdb.retention.time=1h', `--web.listen-address=127.0.0.1:${port}`,
  ]);
  t.after(() => docker(['stop', name]));
  const base = `http://127.0.0.1:${port}`;
  const query = async (path, params) => {
    const response = await fetch(`${base}/api/v1/${path}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(2000) });
    if (!response.ok) throw new Error(`Prometheus HTTP ${response.status}`);
    const result = await response.json();
    if (result.status !== 'success') throw new Error(`Prometheus query failed: ${result.error}`);
    return result.data.result;
  };
  const linkQuery = 'transport_link_rx_power_dbm{domain="microwave",node="test-node",provenance="synthetic",link="microwave-backhaul"}';
  const otherQuery = 'transport_link_rx_power_dbm{domain="microwave",node="test-node",provenance="synthetic",link="site-2-microwave-backhaul"}';
  const value = async (expression) => {
    const result = await query('query', { query: expression });
    return result.length ? Number(result[0].value[1]) : null;
  };
  await waitFor('healthy microwave samples', async () => {
    const first = await value(linkQuery);
    const other = await value(otherQuery);
    return first !== null && first > -65 && other !== null && other > -65;
  });
  const labels = '{domain="microwave",node="test-node",provenance="synthetic",link="microwave-backhaul"}';
  for (const [metric, min, max] of [
    ['tx_power_dbm', 18, 18], ['attenuation_db', 70, 90], ['mse_db', -30, -20],
    ['modulation_bits_per_symbol', 8, 8], ['capacity_mbps', 100, 200],
    ['utilization', 0, 1], ['loss_ratio', 0, 1],
  ]) {
    const reading = await value(`transport_link_${metric}${labels}`);
    assert.ok(reading !== null && reading >= min && reading <= max, `unexpected ${metric}: ${reading}`);
  }
  const start = await value(`timestamp(${linkQuery})`);
  assert.notEqual(start, null);
  const route = lab.snapshot().route;
  await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'degraded' });
  await service.collect();
  await waitFor('degraded microwave sample', async () => {
    const reading = await value(linkQuery);
    const other = await value(otherQuery);
    return reading !== null && reading < -72 && other !== null && other > -65;
  });
  await post('/api/link-condition', { id: 'microwave-backhaul', condition: 'healthy' });
  await service.collect();
  await waitFor('recovered microwave sample', async () => {
    const reading = await value(linkQuery);
    return reading !== null && reading > -65;
  });
  assert.equal(lab.snapshot().route, route);
  const end = await value(`timestamp(${linkQuery})`);
  assert.notEqual(end, null);
  const history = await query('query_range', { query: linkQuery, start: String(start), end: String(end), step: '2' });
  assert.equal(history.length, 1);
  const samples = history[0].values;
  assert.ok(samples.length >= 3, 'expected at least three stored points');
  for (let i = 1; i < samples.length; i++) assert.equal(samples[i][0] - samples[i - 1][0], 2);
  assert.ok(samples.some((sample) => Number(sample[1]) < -72), 'history is missing the degraded phase');
  assert.ok(samples.some((sample) => Number(sample[1]) > -65), 'history is missing the healthy phase');
  const rawHistory = await query('query', { query: `${linkQuery}[1m]` });
  assert.equal(rawHistory.length, 1);
  const scrapes = rawHistory[0].values.filter(([at]) => at >= start && at <= end);
  assert.ok(scrapes.length >= 3, 'expected at least three actual scrapes');
  for (let i = 1; i < scrapes.length; i++) {
    const spacing = scrapes[i][0] - scrapes[i - 1][0];
    assert.ok(spacing >= 1.5 && spacing <= 2.5, `scrapes ${i - 1} and ${i} are ${spacing}s apart`);
  }

  await post('/api/pause', { paused: true });
  await waitFor('stale freshness and missing RX power', async () =>
    await value('transport_observation_fresh{domain="microwave",node="test-node"}') === 0 &&
    await value(linkQuery) === null);
  const retained = await query('query_range', { query: linkQuery, start: String(start), end: String(end), step: '2' });
  assert.deepEqual(retained[0].values, samples, 'historical samples must remain after telemetry becomes stale');
});
