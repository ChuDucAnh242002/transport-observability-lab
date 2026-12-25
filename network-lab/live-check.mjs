import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parsePing, runExperiment } from './experiment.mjs';

const execFile = promisify(execFileCallback);
const topology = fileURLToPath(new URL('./transport.clab.yml', import.meta.url));
const nodes = ['clab-transportobs-site', 'clab-transportobs-core'];
const destination = '10.77.0.2';

async function command(program, args, timeout = 120000) {
  try {
    return (await execFile(program, args, { timeout, maxBuffer: 1024 * 1024 })).stdout;
  } catch (error) {
    throw new Error(`${program} ${args.join(' ')} failed: ${error.stderr?.trim() || error.message}`);
  }
}

async function assertLabRestored() {
  const route = await command('docker', ['exec', nodes[0], 'ip', '-4', 'route', 'show', `${destination}/32`]);
  assert.match(route, /via 10\.77\.1\.2 dev eth1(?:\s|$)/, 'route should be restored to A');
  const output = await command('docker', [
    'exec', nodes[0], 'ping', '-n', '-c', '20', '-i', '0.1', '-W', '1', destination,
  ]);
  const probe = parsePing(output);
  assert.ok(probe.loss < 0.02, 'Path A should have no injected packet loss after cleanup');
  assert.ok(probe.rttMs < 50, 'Path A should have no injected delay after cleanup');
}

test('isolated Containerlab probes the same destination and keeps, rolls back, and cleans up routes', async (t) => {
  const existing = await command('docker', ['ps', '-a', '--format', '{{.Names}}']);
  for (const node of nodes) {
    assert.ok(!existing.split(/\r?\n/).includes(node), `${node} already exists; refusing to alter an existing lab`);
  }

  t.after(async () => {
    await command('containerlab', ['destroy', '-t', topology, '--cleanup']);
  });
  await command('containerlab', ['deploy', '-t', topology]);

  const healthy = await runExperiment({ scenario: 'healthy' });
  assert.equal(healthy.verdict, 'remain');
  assert.equal(healthy.recommendation.eligible, false);
  await assertLabRestored();

  const failover = await runExperiment({ scenario: 'failover' });
  assert.equal(failover.verdict, 'keep');
  assert.equal(failover.routeAfterDecision, 'B');
  assert.ok(failover.observed.loss < failover.baseline.loss);
  assert.ok(failover.observed.rttMs < failover.baseline.rttMs);
  await assertLabRestored();

  const rollback = await runExperiment({ scenario: 'rollback' });
  assert.equal(rollback.verdict, 'rollback');
  assert.equal(rollback.routeAfterDecision, 'A');
  await assertLabRestored();
});
