import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AgentBridge } from './di-agent.mjs';

export function domains(tick, at = Date.now()) {
  const wave = (Math.sin(tick * 1.7) + 1) / 2;
  return {
    at,
    provenance: 'synthetic',
    optical: { role: 'fronthaul', available: true, received_power_dbm: -18 + wave * 2 },
    microwave: { role: 'IP backhaul medium', available: true, signal_dbm: -70 + wave * 10, capacity_mbps: 80 + wave * 40 },
    ip: { role: 'packet layer', utilization: 0.3 + wave * 0.4, loss_ratio: 0.005 + wave * 0.025 },
    control: { independent_wave: (Math.sin(tick * 0.37) + 1) / 2 },
  };
}

export function samples(model, node, pod) {
  const stamp = Math.floor(model.at / 1000);
  const rows = [
    ['link:optical-fronthaul', 'optical_received_power_dbm', model.optical.received_power_dbm, 'dBm', [-40, 0]],
    ['link:microwave-backhaul', 'microwave_signal_dbm', model.microwave.signal_dbm, 'dBm', [-100, -30]],
    ['link:microwave-backhaul', 'microwave_capacity_mbps', model.microwave.capacity_mbps, 'Mbit/s', [0, 200]],
    ['service:ip', 'ip_utilization', model.ip.utilization, 'share', [0, 1]],
    ['service:ip', 'ip_loss_ratio', model.ip.loss_ratio, 'share', [0, 1]],
    ['service:control', 'control_wave', model.control.independent_wave, 'share', [0, 1]],
    [`pod:${pod}`, 'telemetry_work_ms', model.workMs, 'ms', [0, 400]],
  ];
  return rows.map(([subject, metric_type, value, unit, range]) => ({
    node_id: node, subject, metric_type, value, unit, range, timestamp_unix: stamp,
    event_id: createHash('sha256').update(`domain-service|${node}|${subject}|${metric_type}|${stamp}`).digest('hex').slice(0, 16),
  }));
}

export function createDomainService({ agent, node, pod, clock = Date.now }) {
  if (!node || !pod) throw new Error('NODE_NAME and POD_UID are required');
  let tick = 0;
  let model = null;
  let status = { state: 'waiting', error: null, lastSuccess: null };
  let busy = false;
  async function collect() {
    if (busy) return;
    busy = true;
    try {
      const start = performance.now();
      const duration = 25 + ((tick * 97) % 301);
      while (performance.now() - start < duration) Math.sqrt(performance.now());
      model = { ...domains(++tick, clock()), workMs: Math.min(performance.now() - start, 400) };
      for (const sample of samples(model, node, pod)) {
        await agent.request('/ingest-sample', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sample),
        });
      }
      status = { state: 'connected', error: null, lastSuccess: clock() };
    } catch (error) {
      status = { ...status, state: 'error', error: error.message };
      console.error(`domain telemetry: ${error.message}`);
    } finally {
      busy = false;
    }
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    try {
      if (req.method !== 'GET') { res.writeHead(405); res.end(JSON.stringify({ error: 'Method not allowed' })); return; }
      if (req.url === '/healthz') { res.end(JSON.stringify({ ok: true })); return; }
      if (req.url === '/domains') { res.end(JSON.stringify({ model, status, node, pod })); return; }
      if (req.url === '/insights') {
        const [state, candidates] = await Promise.all([
          agent.request('/state').then((r) => r.json()),
          agent.request('/candidates?status=all').then((r) => r.json()),
        ]);
        res.end(JSON.stringify({ state, candidates }));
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
  const agent = new AgentBridge(process.env.DI_AGENT_URL ?? 'http://127.0.0.1:8080', process.env.NODE_NAME);
  const service = createDomainService({ agent, node: process.env.NODE_NAME, pod: process.env.POD_UID });
  service.server.listen(9091, '0.0.0.0', () => console.log('Domain telemetry listening on 9091'));
  void service.collect();
  const timer = setInterval(() => void service.collect(), 2000);
  service.server.on('close', () => clearInterval(timer));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
