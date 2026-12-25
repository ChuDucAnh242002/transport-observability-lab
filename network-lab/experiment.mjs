import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { AgentBridge } from '../src/di-agent.mjs';

const exec = promisify(execFile);
const SITE = 'clab-transportobs-site';
const CORE = 'clab-transportobs-core';
const LABEL = 'transport-observability-lab';
const OWNER = 'isolated-network-demo';
const DESTINATION = '10.77.0.2';
const PATHS = {
  A: { iface: 'eth1', gateway: '10.77.1.2' },
  B: { iface: 'eth2', gateway: '10.77.2.2' },
};
const SCENARIOS = ['healthy', 'failover', 'rollback'];

export async function docker(args, { ping = false } = {}) {
  try {
    const result = await exec('docker', args, { timeout: 35000, maxBuffer: 1024 * 1024 });
    return result.stdout;
  } catch (error) {
    if (ping && error.code === 1 && typeof error.stdout === 'string') return error.stdout;
    throw new Error(`docker ${args.join(' ')} failed: ${error.stderr?.trim() || error.message}`);
  }
}

export function parsePing(output) {
  const counts = output.match(/(\d+) packets transmitted, (\d+) received/);
  const rtt = output.match(/(?:rtt|round-trip) min\/avg\/max\/(?:mdev|stddev) = [\d.]+\/([\d.]+)\//);
  if (!counts || Number(counts[1]) === 0 || Number(counts[2]) > Number(counts[1])) {
    throw new Error('Cannot parse ping packet counts');
  }
  const sent = Number(counts[1]);
  const received = Number(counts[2]);
  if (received && !rtt) throw new Error('Ping reported replies without average RTT');
  return { sent, received, loss: (sent - received) / sent, rttMs: rtt ? Number(rtt[1]) : null };
}

export async function assertOwned(run = docker) {
  for (const name of [SITE, CORE]) {
    const value = await run(['inspect', '--format', `{{index .Config.Labels "${LABEL}"}}`, name]);
    if (value.trim() !== OWNER) throw new Error(`${name} is not the expected isolated lab container`);
  }
}

async function site(run, ...args) {
  return run(['exec', SITE, ...args]);
}

async function ping(run) {
  return parsePing(await run(['exec', SITE, 'ping', '-n', '-c', '20', '-i', '0.1', '-W', '1', DESTINATION], { ping: true }));
}

async function route(run) {
  const output = await site(run, 'ip', '-4', 'route', 'show', `${DESTINATION}/32`);
  const match = output.trim().match(/^10\.77\.0\.2(?:\/32)? via (10\.77\.[12]\.2) dev (eth[12])(?:\s|$)/);
  if (!match || (match[1] === '10.77.1.2') !== (match[2] === 'eth1')) {
    throw new Error(`Unexpected destination route: ${output.trim() || '(missing)'}`);
  }
  return match[2] === 'eth1' ? 'A' : 'B';
}

async function setRoute(run, path) {
  const { iface, gateway } = PATHS[path];
  await site(run, 'ip', 'route', 'replace', `${DESTINATION}/32`, 'via', gateway, 'dev', iface);
  if (await route(run) !== path) throw new Error(`Route did not change to ${path}`);
}

async function resetFaults(run) {
  for (const { iface } of Object.values(PATHS)) {
    await site(run, 'tc', 'qdisc', 'replace', 'dev', iface, 'root', 'pfifo');
  }
}

async function impair(run, path) {
  await site(run, 'tc', 'qdisc', 'replace', 'dev', PATHS[path].iface, 'root', 'netem', 'delay', '100ms', 'loss', '50%');
}

export function assess(baseline, backup) {
  if (baseline.rttMs === null || backup.rttMs === null) return { eligible: false, reason: 'Probe has no RTT; do not infer path health.' };
  if (baseline.loss < 0.02 && baseline.rttMs < 50) return { eligible: false, reason: 'Active path is not degraded.' };
  if (backup.loss >= 0.02 || backup.rttMs >= 50) return { eligible: false, reason: 'Backup path is degraded.' };
  if (backup.loss >= baseline.loss || backup.rttMs >= baseline.rttMs) return { eligible: false, reason: 'Backup does not improve both loss and RTT.' };
  return { eligible: true, reason: 'Backup probe is healthier on both measures.' };
}

export async function publishProbe(agent, nodeId, path, probe, at = Date.now()) {
  const timestamp = Math.floor(at / 1000);
  const subject = `link:packet-${path.toLowerCase()}`;
  const values = [['probe_loss_ratio', probe.loss, 'share', [0, 1]]];
  if (probe.rttMs !== null) values.push(['probe_rtt_ms', probe.rttMs, 'ms', [0, 1000]]);
  for (const [metric_type, value, unit, range] of values) {
    const event_id = createHash('sha256').update(`packet-probe|${nodeId}|${subject}|${metric_type}|${timestamp}`).digest('hex').slice(0, 16);
    await agent.request('/ingest-sample', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ node_id: nodeId, subject, metric_type, value, unit, range, timestamp_unix: timestamp, event_id }),
    });
  }
}

export async function runExperiment({ scenario = 'failover', agent = null, nodeId = '', run = docker } = {}) {
  if (!SCENARIOS.includes(scenario)) throw new Error(`Unknown scenario "${scenario}". Choose ${SCENARIOS.join(', ')}.`);
  await assertOwned(run);
  if (await route(run) !== 'A') throw new Error('Expected the dedicated destination route to start on A; restore it first.');

  try {
    await resetFaults(run);
    if (scenario !== 'healthy') await impair(run, 'A');

    const baseline = await ping(run);
    if (agent) await publishProbe(agent, nodeId, 'A', baseline);

    await setRoute(run, 'B');
    const backup = await ping(run);
    if (agent) await publishProbe(agent, nodeId, 'B', backup);
    await setRoute(run, 'A');

    const recommendation = assess(baseline, backup);
    if (scenario === 'healthy') {
      if (recommendation.eligible) throw new Error('Healthy scenario unexpectedly recommended a route change.');
      return { scenario, baseline, backup, recommendation, verdict: 'remain', routeAfterDecision: await route(run) };
    }
    if (!recommendation.eligible) throw new Error('No safe route trial: ' + recommendation.reason);

    await setRoute(run, 'B');
    if (scenario === 'rollback') await impair(run, 'B');
    const observed = await ping(run);
    const kept = observed.rttMs !== null && observed.loss < baseline.loss && observed.rttMs < baseline.rttMs;
    if (kept) {
      if (scenario === 'rollback') throw new Error('Rollback scenario unexpectedly kept the impaired backup.');
    } else {
      await setRoute(run, 'A');
      if (scenario === 'failover') throw new Error('Failover scenario failed verification and rolled back.');
    }
    if (agent) await publishProbe(agent, nodeId, 'B', observed);
    return {
      scenario, baseline, backup, recommendation, observed,
      verdict: kept ? 'keep' : 'rollback',
      routeAfterDecision: await route(run),
    };
  } finally {
    await assertOwned(run);
    try {
      await resetFaults(run);
    } finally {
      await setRoute(run, 'A');
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const scenarioArgs = args.filter((arg) => arg.startsWith('--scenario='));
  const hasLegacyRollback = args.includes('--fail-after-switch');
  if (args.length > 1 || (args.length === 1 && !scenarioArgs.length && !hasLegacyRollback) ||
      scenarioArgs.length > 1 || (scenarioArgs.length && hasLegacyRollback)) {
    console.error('Usage: node network-lab/experiment.mjs [--scenario=healthy|failover|rollback]');
    process.exitCode = 2;
  } else {
    const scenario = hasLegacyRollback ? 'rollback' : scenarioArgs[0]?.split('=')[1] ?? 'failover';
    const url = process.env.PACKET_AGENT_URL;
    const nodeId = process.env.PACKET_AGENT_NODE_ID;
    if (!!url !== !!nodeId) {
      console.error('PACKET_AGENT_URL and PACKET_AGENT_NODE_ID must be set together');
      process.exitCode = 2;
    } else {
      let agent;
      try {
        agent = url ? new AgentBridge(url, nodeId) : null;
      } catch (error) {
        console.error(error.message); process.exitCode = 2;
      }
      if (!process.exitCode) runExperiment({ scenario, agent, nodeId })
        .then((result) => console.log(JSON.stringify(result, null, 2)))
        .catch((error) => {
          console.error(`Experiment failed: ${error.message}`);
          process.exitCode = 1;
        });
    }
  }
}
