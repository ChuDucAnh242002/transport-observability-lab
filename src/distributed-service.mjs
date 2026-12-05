import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AgentBridge } from './di-agent.mjs';
import { DOMAIN_NAMES, SCENARIOS } from './distributed.mjs';

export function observation(domain, scenario, at) {
  if (!DOMAIN_NAMES.includes(domain) || !SCENARIOS.includes(scenario)) throw new Error('Invalid domain or scenario');
  const phase = Math.floor(at / 2000);
  const shared = (Math.sin(phase * 0.41) + 1) / 2;
  const optical = (Math.sin(phase * 0.23) + 1) / 2;
  const microwave = (Math.sin(phase * 0.31) + 1) / 2;
  const ip = (Math.sin(phase * 0.17) + 1) / 2;
  const control = (Math.sin(phase * 0.071) + 1) / 2;
  const fault = scenario === 'shared-fault' ? 0.5 + 0.5 * shared : 1;
  if (domain === 'optical') return {
    received_power_dbm: -17 + optical - (scenario === 'optical-fault' ? 8 * fault : 0),
  };
  if (domain === 'microwave') {
    const degradation = ['microwave-only-fault', 'microwave-fault', 'shared-fault'].includes(scenario) ? fault : 0;
    return { signal_dbm: -60 + 3 * microwave - 20 * degradation, capacity_mbps: 120 + 10 * microwave - 70 * degradation };
  }
  const degradation = ['ip-fault', 'microwave-fault', 'shared-fault'].includes(scenario) ? fault : 0;
  return { utilization: 0.35 + 0.1 * ip, loss_ratio: 0.005 + 0.002 * ip + 0.08 * degradation, control_wave: control };
}

const definitions = {
  optical: { subject: 'link:optical-fronthaul', metrics: { received_power_dbm: ['optical_received_power_dbm', 'dBm', [-40, 0]] } },
  microwave: { subject: 'link:microwave-backhaul', metrics: {
    signal_dbm: ['microwave_signal_dbm', 'dBm', [-100, -30]],
    capacity_mbps: ['microwave_capacity_mbps', 'Mbit/s', [0, 200]],
  } },
  ip: { subject: 'service:ip', metrics: {
    utilization: ['ip_utilization', 'share', [0, 1]],
    loss_ratio: ['ip_loss_ratio', 'share', [0, 1]],
    control_wave: ['control_wave', 'share', [0, 1]],
  } },
};

export function samples(domain, metrics, node, at) {
  const { subject, metrics: specs } = definitions[domain];
  const timestamp = Math.floor(at / 1000);
  return Object.entries(specs).map(([key, [metric_type, unit, range]]) => ({
    node_id: node, subject, metric_type, value: metrics[key], unit, range, timestamp_unix: timestamp,
    event_id: createHash('sha256').update(`distributed|${node}|${subject}|${metric_type}|${timestamp}`).digest('hex').slice(0, 16),
  }));
}

export function createDistributedService({ domain, node, pod, agent, scenarioURL, fetcher = fetch, clock = Date.now }) {
  if (!DOMAIN_NAMES.includes(domain) || !node || !pod) throw new Error('DOMAIN, NODE_NAME and POD_UID are required');
  let current = null;
  let status = { state: 'waiting', error: null, lastSuccess: null };
  let busy = false;
  async function collect() {
    if (busy) return;
    busy = true;
    try {
      const response = await fetcher(scenarioURL, { signal: AbortSignal.timeout(3000), redirect: 'error' });
      if (!response.ok) throw new Error(`scenario: HTTP ${response.status}`);
      const scenario = await response.json();
      if (!SCENARIOS.includes(scenario.name) || !Number.isInteger(scenario.revision)) throw new Error('Invalid scenario response');
      const at = clock();
      const metrics = observation(domain, scenario.name, at);
      current = { domain, node, pod, source: `domain-${domain}`, provenance: 'synthetic', at, scenario, metrics };
      for (const sample of samples(domain, metrics, node, at)) {
        await agent.request('/ingest-sample', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sample),
        });
      }
      status = { state: 'connected', error: null, lastSuccess: clock() };
    } catch (error) {
      status = { ...status, state: 'error', error: error.message };
      console.error(`${domain} telemetry: ${error.message}`);
    } finally { busy = false; }
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    try {
      if (req.method !== 'GET') { res.writeHead(405); res.end(JSON.stringify({ error: 'Method not allowed' })); return; }
      if (req.url === '/healthz') { res.end(JSON.stringify({ ok: true })); return; }
      if (req.url === '/observation') { res.end(JSON.stringify({ current, status })); return; }
      if (req.url === '/insights') {
        const [state, candidates] = await Promise.all([
          agent.request('/state').then((r) => r.json()),
          agent.request('/candidates?status=all').then((r) => r.json()),
        ]);
        if (state.owner !== node) throw new Error(`Agent owner mismatch: ${state.owner}`);
        res.end(JSON.stringify({ domain, node, pod, source: `domain-${domain}`, state, candidates }));
        return;
      }
      res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' }));
    } catch (error) {
      res.writeHead(502); res.end(JSON.stringify({ error: error.message }));
    }
  });
  return { server, collect };
}

function main() {
  const { DOMAIN: domain, NODE_NAME: node, POD_UID: pod } = process.env;
  const agent = new AgentBridge('http://127.0.0.1:8080', node);
  const service = createDistributedService({
    domain, node, pod, agent, scenarioURL: 'http://dashboard:8787/api/domain-scenario',
  });
  service.server.listen(9091, '0.0.0.0', () => console.log(`${domain} telemetry listening on 9091`));
  void service.collect();
  const timer = setInterval(() => void service.collect(), 2000);
  service.server.on('close', () => clearInterval(timer));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
