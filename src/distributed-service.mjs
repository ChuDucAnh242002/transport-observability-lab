import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AgentBridge } from './di-agent.mjs';
import { DOMAIN_NAMES, SCENARIOS, linkMetricSpecs, topology } from './distributed.mjs';

const definitions = {
  optical: { subject: 'link:optical-fronthaul', metrics: { received_power_dbm: ['optical_received_power_dbm', 'dBm', [-40, 0]] } },
  microwave: { subject: 'link:microwave-backhaul', metrics: {
    signal_dbm: ['microwave_signal_dbm', 'dBm', [-100, -30]],
    capacity_mbps: ['microwave_capacity_mbps', 'Mbit/s', [0, 200]],
    ip_loss_ratio: ['microwave_ip_loss_ratio', 'share', [0, 1]],
    control_wave: ['microwave_control_wave', 'share', [0, 1]],
  } },
  ip: { subject: 'service:ip', metrics: {
    utilization: ['ip_utilization', 'share', [0, 1]],
    loss_ratio: ['ip_loss_ratio', 'share', [0, 1]],
    control_wave: ['control_wave', 'share', [0, 1]],
  } },
};

export function samples(domain, metrics, node, at, revision = 0) {
  const { subject, metrics: specs } = definitions[domain];
  const timestamp = Math.floor(at / 1000);
  return Object.entries(specs).filter(([key]) => Object.hasOwn(metrics, key)).map(([key, [metric_type, unit, range]]) => ({
    node_id: node, subject, metric_type, value: metrics[key], unit, range, timestamp_unix: timestamp,
    event_id: createHash('sha256').update(`distributed|${node}|${subject}|${metric_type}|${timestamp}|${revision}`).digest('hex').slice(0, 16),
  }));
}

function linkSamples(links, node, at, revision) {
  const timestamp = Math.floor(at / 1000);
  return Object.entries(links).flatMap(([id, metrics]) => Object.entries(metrics).map(([key, value]) => {
    const [unit, range] = linkMetricSpecs[key];
    const subject = `link:${id}`;
    const metric_type = `link_${key}`;
    return { node_id: node, subject, metric_type, value, unit, range, timestamp_unix: timestamp,
      event_id: createHash('sha256').update(`distributed|${node}|${subject}|${metric_type}|${timestamp}|${revision}`).digest('hex').slice(0, 16) };
  }));
}

function validLinks(domain, links) {
  const expectedLinks = topology.links.filter((link) => link.domain === domain);
  if (!links || typeof links !== 'object') return false;
  return expectedLinks.every((link) => {
    const values = links[link.id];
    if (!values || typeof values !== 'object') return false;
    const expected = domain === 'optical' ? ['available', 'received_power_dbm']
      : [...(domain === 'microwave' ? ['signal_dbm', 'capacity_mbps'] : []), 'available',
        ...(values.available === 1 ? [
          'utilization', 'loss_ratio', 'delay_ms',
          ...(domain === 'microwave' ? ['rx_power_dbm', 'tx_power_dbm', 'attenuation_db', 'mse_db', 'modulation_bits_per_symbol'] : []),
        ] : [])];
    return (values.available === 0 || values.available === 1) &&
      Object.keys(values).length === expected.length &&
      expected.every((key) => Number.isFinite(values[key]) &&
        values[key] >= linkMetricSpecs[key][1][0] && values[key] <= linkMetricSpecs[key][1][1]) &&
      (domain !== 'microwave' || values.available !== 1 || [2, 4, 6, 8].includes(values.modulation_bits_per_symbol));
  });
}

function metricsText(domain, node, pod, current, status, now) {
  const escape = (value) => value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"');
  const labels = `domain="${escape(domain)}",node="${escape(node)}",pod="${escape(pod)}",provenance="synthetic"`;
  const fresh = current !== null && now - current.at >= 0 && now - current.at <= 10000;
  const lines = [
    '# HELP transport_observation_fresh Whether the latest synthetic observation is at most 10 seconds old.',
    '# TYPE transport_observation_fresh gauge',
    `transport_observation_fresh{${labels}} ${fresh ? 1 : 0}`,
    '# HELP transport_agent_publish_success Whether the most recent di-agent publication succeeded.',
    '# TYPE transport_agent_publish_success gauge',
    `transport_agent_publish_success{${labels}} ${status.state === 'connected' ? 1 : 0}`,
  ];
  if (current) {
    lines.push('# HELP transport_observation_timestamp_seconds Time of the last synthetic observation.',
      '# TYPE transport_observation_timestamp_seconds gauge',
      `transport_observation_timestamp_seconds{${labels}} ${current.at / 1000}`);
  }
  if (fresh) {
    for (const [key, [metric, unit]] of Object.entries(definitions[domain].metrics)) {
      if (!Object.hasOwn(current.metrics, key)) continue;
      lines.push(`# HELP transport_${metric} Synthetic ${metric} (${unit}).`,
        `# TYPE transport_${metric} gauge`,
        `transport_${metric}{${labels}} ${current.metrics[key]}`);
    }
    for (const [key, [unit]] of Object.entries(linkMetricSpecs)) {
      const entries = Object.entries(current.links).filter(([, values]) => Object.hasOwn(values, key));
      if (!entries.length) continue;
      lines.push(`# HELP transport_link_${key} Synthetic per-link ${key} (${unit}).`,
        `# TYPE transport_link_${key} gauge`);
      for (const [id, values] of entries) {
        const link = topology.links.find((item) => item.id === id);
        lines.push(`transport_link_${key}{${labels},site="${escape(link.site)}",link="${escape(id)}"} ${values[key]}`);
      }
    }
  }
  return lines.join('\n') + '\n';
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
      if (!SCENARIOS.includes(scenario.name) || !Number.isInteger(scenario.revision) || typeof scenario.paused !== 'boolean') throw new Error('Invalid scenario response');
      if (scenario.paused) return;
      const sample = scenario.sample;
      const metrics = sample?.metrics?.[domain];
      const expected = Object.keys(definitions[domain].metrics).filter((key) =>
        domain !== 'microwave' || !['ip_loss_ratio', 'control_wave'].includes(key));
      if (!sample || !Number.isFinite(sample.at) || clock() < sample.at || clock() - sample.at > 10000 ||
          sample.scenario?.name !== scenario.name || sample.scenario?.revision !== scenario.revision ||
          !['A', 'B'].includes(sample.route) || !metrics || expected.some((key) => !Number.isFinite(metrics[key])) ||
          !validLinks(domain, sample.links) ||
          (domain === 'microwave' && (
            (sample.links['microwave-backhaul'].available === 0
              ? Object.hasOwn(metrics, 'ip_loss_ratio') || Object.hasOwn(metrics, 'control_wave')
              : !Number.isFinite(metrics.ip_loss_ratio) || !Number.isFinite(metrics.control_wave))))) {
        throw new Error('Invalid or stale shared simulation sample');
      }
      if (current?.at === sample.at && current.scenario.revision === scenario.revision && status.state === 'connected') return;
      const { at } = sample;
      const links = Object.fromEntries(topology.links.filter((link) => link.domain === domain)
        .map((link) => [link.id, sample.links[link.id]]));
      current = { domain, node, pod, source: `domain-${domain}`, provenance: 'synthetic', at,
        scenario: sample.scenario, route: sample.route, metrics, links };
      for (const sample of [...samples(domain, metrics, node, at, scenario.revision), ...linkSamples(links, node, at, scenario.revision)]) {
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
      if (req.url === '/metrics') {
        res.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
        res.end(metricsText(domain, node, pod, current, status, clock()));
        return;
      }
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
  const agent = new AgentBridge(process.env.DI_AGENT_URL ?? 'http://127.0.0.1:8080', node);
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
