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

async function site(...args) {
  return docker(['exec', SITE, ...args]);
}

async function ping(address) {
  return parsePing(await docker(['exec', SITE, 'ping', '-n', '-c', '20', '-i', '0.1', '-W', '1', address], { ping: true }));
}

async function route() {
  const output = await site('ip', '-4', 'route', 'show', `${DESTINATION}/32`);
  const match = output.trim().match(/^10\.77\.0\.2(?:\/32)? via (10\.77\.[12]\.2) dev (eth[12])(?:\s|$)/);
  if (!match || (match[1] === '10.77.1.2') !== (match[2] === 'eth1')) {
    throw new Error(`Unexpected destination route: ${output.trim() || '(missing)'}`);
  }
  return match[2] === 'eth1' ? 'A' : 'B';
}

async function setRoute(path) {
  const iface = path === 'A' ? 'eth1' : 'eth2';
  const gateway = path === 'A' ? '10.77.1.2' : '10.77.2.2';
  await site('ip', 'route', 'replace', `${DESTINATION}/32`, 'via', gateway, 'dev', iface);
  if (await route() !== path) throw new Error(`Route did not change to ${path}`);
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

export async function runExperiment({ failAfterSwitch = false, agent = null, nodeId = '' } = {}) {
  await assertOwned();
  if (await route() !== 'A') throw new Error('Expected the dedicated destination route to start on A; restore it first.');
  const baseline = await ping(DESTINATION);
  if (agent) await publishProbe(agent, nodeId, 'A', baseline);
  const backup = await ping('10.77.2.2');
  if (agent) await publishProbe(agent, nodeId, 'B', backup);
  const recommendation = assess(baseline, backup);
  console.log(JSON.stringify({ baseline, backup, recommendation }, null, 2));
  if (!recommendation.eligible) throw new Error('No safe route trial: ' + recommendation.reason);
  await assertOwned();
  if (await route() !== 'A') throw new Error('Test route changed during probing; refusing the trial.');
  let switched = false;
  let kept = false;
  let observed;
  try {
    switched = true;
    await setRoute('B');
    if (failAfterSwitch) await site('tc', 'qdisc', 'replace', 'dev', 'eth2', 'root', 'netem', 'delay', '100ms', 'loss', '50%');
    observed = await ping(DESTINATION);
    kept = observed.rttMs !== null && observed.loss < baseline.loss && observed.rttMs < baseline.rttMs;
    console.log(JSON.stringify({ route: 'B', observed, verdict: kept ? 'keep' : 'rollback' }, null, 2));
  } finally {
    if (switched && !kept) {
      await setRoute('A');
      console.log('Restored the dedicated destination route to A.');
    }
  }
  if (agent) await publishProbe(agent, nodeId, 'B', observed);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--fail-after-switch') || args.length > 1) {
    console.error('Usage: node network-lab/experiment.mjs [--fail-after-switch]');
    process.exitCode = 2;
  } else {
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
      if (!process.exitCode) runExperiment({ failAfterSwitch: args.length === 1, agent, nodeId }).catch((error) => {
        console.error(`Experiment failed: ${error.message}`);
        process.exitCode = 1;
      });
    }
  }
}
