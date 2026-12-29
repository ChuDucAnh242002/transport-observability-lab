import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { TransportLab } from './simulator.mjs';
import { AgentBridge } from './di-agent.mjs';
import { collectDomains, topology } from './distributed.mjs';
import { DiscoveryInventory } from './discovery.mjs';
import { foundryFromEnv } from './foundry.mjs';

const distDir = new URL('../dist/', import.meta.url);
const assetTypes = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', png: 'image/png' };

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function body(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('Content-Type must be application/json');
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 4096) throw new Error('Request body is too large');
  }
  const parsed = JSON.parse(data);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object');
  return parsed;
}

export function createLabServer({ lab = new TransportLab(), bridge = null, domainURL = null, distributedURLs = null, foundry = null,
  publicOrigin = null, privateOrigin = null, discoveryProvider, discoveryClock = Date.now,
  grafanaURL = 'http://127.0.0.1:3000/d/transport-lab/transport-telemetry' } = {}) {
  if (publicOrigin !== null) {
    const url = new URL(publicOrigin);
    if (url.protocol !== 'https:' || url.origin !== publicOrigin || url.username || url.password) {
      throw new Error('LAB_PUBLIC_ORIGIN must be an HTTPS origin without a path or credentials');
    }
  }
  if (privateOrigin !== null) {
    const url = new URL(privateOrigin);
    if (!publicOrigin || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
        url.origin !== privateOrigin || url.username || url.password) {
      throw new Error('LAB_PRIVATE_ORIGIN requires LAB_PUBLIC_ORIGIN and an HTTP 127.0.0.1 origin without a path or credentials');
    }
  }
  const grafana = new URL(grafanaURL);
  if (!['http:', 'https:'].includes(grafana.protocol) || grafana.username || grafana.password) {
    throw new Error('GRAFANA_URL must be an HTTP(S) URL without credentials');
  }
  const discovery = new DiscoveryInventory({ provider: discoveryProvider, clock: discoveryClock });
  let investigatingWithAI = false;
  function investigate() {
    for (const siteId of ['site-1', 'site-2']) investigateSite(siteId);
  }
  function investigateSite(siteId) {
    const workflow = lab.site(siteId).workflow;
    if (workflow.count < 3 || workflow.discovery.state !== 'not-requested') return;
    const id = workflow.id;
    if (!distributedURLs) {
      workflow.discovery = { state: 'unavailable', reason: 'Distributed di-agent insights are not configured.' };
      return;
    }
    workflow.discovery = { state: 'checking' };
    void collectDomains(distributedURLs, '/insights').then((results) => {
      if (workflow.id !== id) return;
      const domains = Object.fromEntries(Object.entries(results).map(([domain, result]) => {
        if (!result.ok) return [domain, { error: result.error }];
        if (!Array.isArray(result.data?.candidates) || result.data.candidates.some((candidate) =>
          !candidate || typeof candidate.FromID !== 'string' || typeof candidate.ToID !== 'string' || typeof candidate.Status !== 'string')) {
          return [domain, { error: 'Invalid candidate response' }];
        }
        const relevant = result.data.candidates.filter((candidate) =>
          /microwave|optical|ip_loss|link_/i.test(`${candidate.FromID} ${candidate.ToID}`));
        return [domain, { candidates: relevant.slice(0, 10).map((candidate) => ({
          from: candidate.FromID, to: candidate.ToID, status: candidate.Status,
        })), total: relevant.length }];
      }));
      workflow.discovery = { state: 'checked', domains };
    }).catch((error) => {
      if (workflow.id === id) workflow.discovery = { state: 'unavailable', reason: error.message };
    });
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-security-policy', "default-src 'self'; connect-src 'self'; img-src 'self' https://tile.openstreetmap.org https://a.tile.opentopomap.org; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('x-content-type-options', 'nosniff');
    try {
      const url = new URL(req.url, 'http://localhost');
      const asset = /^\/assets\/([a-zA-Z0-9_-]+\.(js|css|png))$/.exec(url.pathname);
      if (req.method === 'GET' && (url.pathname === '/' || asset)) {
        const file = asset ? `assets/${asset[1]}` : 'index.html';
        let content;
        try {
          content = await readFile(new URL(file, distDir));
        } catch (error) {
          if (error.code === 'ENOENT') return json(res, 404, { error: 'Frontend asset not found; run npm run build' });
          throw error;
        }
        res.writeHead(200, { 'content-type': asset ? assetTypes[asset[2]] : 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(content);
      } else if (req.method === 'GET' && url.pathname === '/api/state') {
        const state = lab.snapshot();
        investigate();
        json(res, 200, { ...state, grafanaURL: grafana.href, workflow: { ...state.workflow, discovery: lab.workflow.discovery }, ai: { enabled: !!foundry, busy: investigatingWithAI, privateOrigin }, bridge: bridge?.status ?? { enabled: false, state: 'disabled' } });
      } else if (req.method === 'GET' && url.pathname === '/api/discovery/snapshot') {
        json(res, 200, discovery.read());
      } else if (req.method === 'GET' && url.pathname === '/api/insights') {
        if (!bridge) return json(res, 503, { error: 'di-agent bridge is disabled' });
        try {
          json(res, 200, await bridge.insights());
        } catch (error) {
          json(res, 502, { error: `di-agent insights unavailable: ${error.message}` });
        }
      } else if (req.method === 'GET' && ['/api/domain-topology', '/api/domain-scenario', '/api/distributed-domains', '/api/distributed-insights'].includes(url.pathname)) {
        if (!distributedURLs) return json(res, 503, { error: 'Distributed domains are disabled' });
        if (url.pathname === '/api/domain-topology') return json(res, 200, topology);
        if (url.pathname === '/api/domain-scenario') {
          const state = lab.snapshot();
          return json(res, 200, { name: state.scenario, revision: state.revision, paused: state.paused, sample: state.domainSample });
        }
        const path = url.pathname === '/api/distributed-domains' ? '/observation' : '/insights';
        json(res, 200, await collectDomains(distributedURLs, path));
      } else if (req.method === 'GET' && ['/api/domains', '/api/domain-insights'].includes(url.pathname)) {
        if (!domainURL) return json(res, 503, { error: 'Domain service is disabled' });
        try {
          const path = url.pathname === '/api/domains' ? '/domains' : '/insights';
          const response = await fetch(`${domainURL}${path}`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          json(res, 200, await response.json());
        } catch (error) {
          json(res, 502, { error: `Domain service unavailable: ${error.message}` });
        }
      } else if (req.method === 'POST' && ['/api/link-condition', '/api/timing-condition', '/api/scenario', '/api/pause', '/api/apply', '/api/reset', '/api/domain-scenario', '/api/discovery/refresh', '/api/workflow/approve', '/api/workflow/dismiss', '/api/workflow/ai-investigate'].includes(url.pathname)) {
        const origin = req.headers.origin;
        if ((origin && origin !== (publicOrigin ?? `http://${req.headers.host}`) && origin !== privateOrigin) || req.headers['sec-fetch-site'] === 'cross-site') {
          return json(res, 403, { error: 'Cross-origin requests are not allowed' });
        }
        const input = await body(req);
        if (url.pathname === '/api/discovery/refresh') {
          const state = await discovery.refresh();
          json(res, state.status === 'unavailable' ? 502 : 200, state);
          return;
        }
        if (url.pathname === '/api/workflow/ai-investigate') {
          if (!foundry) return json(res, 503, { error: 'Azure Foundry is not configured.' });
          if (investigatingWithAI) return json(res, 409, { error: 'An AI investigation is already running.' });
          const siteId = input.site ?? 'site-1';
          if (!['site-1', 'site-2'].includes(siteId)) return json(res, 400, { error: 'Unknown site' });
          const workflow = lab.snapshot().sites[siteId].workflow;
          if (workflow.id !== input.id || !workflow.evidence || !['blocked', 'verifying', 'completed', 'rolled-back'].includes(workflow.status)) {
            return json(res, 409, { error: 'Workflow evidence is no longer available; refresh and try again.' });
          }
          investigatingWithAI = true;
          try {
            const result = await foundry.investigate(workflow);
            const current = lab.snapshot().sites[siteId].workflow;
            if (current.id !== workflow.id || current.status !== workflow.status || current.evidence?.at !== workflow.evidence.at) {
              return json(res, 409, { error: 'Workflow changed during the investigation; discard this result and refresh.' });
            }
            return json(res, 200, { ...result, site: siteId, workflowId: workflow.id, evidenceAt: workflow.evidence.at });
          } catch (error) {
            return json(res, 502, { error: error.message });
          } finally {
            investigatingWithAI = false;
          }
        }
        if (url.pathname === '/api/domain-scenario') {
          if (!distributedURLs) return json(res, 503, { error: 'Distributed domains are disabled' });
          lab.setScenario(input.scenario);
          const state = lab.snapshot();
          return json(res, 200, { name: state.scenario, revision: state.revision, paused: state.paused, sample: state.domainSample });
        }
        if (url.pathname === '/api/scenario') lab.setScenario(input.scenario);
        if (url.pathname === '/api/link-condition') lab.setLinkCondition(input.id, input.condition);
        if (url.pathname === '/api/timing-condition') lab.setTimingCondition(input.site, input.source, input.condition);
        if (url.pathname === '/api/pause') lab.setPaused(input.paused);
        if (url.pathname === '/api/apply') lab.apply(input.site ?? 'site-1');
        if (url.pathname === '/api/reset') lab.reset();
        if (['/api/workflow/approve', '/api/workflow/dismiss'].includes(url.pathname)) {
          return json(res, 410, { error: 'Workflow decisions are automatic; operator approval is no longer used.' });
        }
        json(res, 200, lab.snapshot());
      } else {
        json(res, 404, { error: 'Not found' });
      }
    } catch (error) {
      json(res, 400, { error: error.message });
    }
  });
  server.investigate = investigate;
  return server;
}

async function main() {
  const port = Number(process.env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
  const lab = new TransportLab();
  const bridge = process.env.DI_AGENT_URL ? new AgentBridge(process.env.DI_AGENT_URL, process.env.DI_AGENT_NODE_ID) : null;
  const domainURL = process.env.DOMAIN_SERVICE_URL ?? null;
  if (domainURL && domainURL !== 'http://domain-telemetry:9091') throw new Error('DOMAIN_SERVICE_URL must be the dedicated lab service URL');
  if (process.env.DISTRIBUTED_DOMAINS && process.env.DISTRIBUTED_DOMAINS !== '1') throw new Error('DISTRIBUTED_DOMAINS must be 1');
  const distributedURLs = process.env.DISTRIBUTED_DOMAINS === '1' ? {
    optical: 'http://domain-optical:9091', microwave: 'http://domain-microwave:9091', ip: 'http://domain-ip:9091',
  } : null;
  const foundryVariables = ['AZURE_FOUNDRY_ENDPOINT', 'AZURE_FOUNDRY_DEPLOYMENT', 'AZURE_FOUNDRY_API_KEY'];
  const missingFoundryVariables = foundryVariables.filter((name) => !process.env[name]);
  if (missingFoundryVariables.length) {
    console.warn(`Azure Foundry unavailable: missing ${missingFoundryVariables.join(', ')}.`);
  }
  const server = createLabServer({ lab, bridge, domainURL, distributedURLs,
    foundry: missingFoundryVariables.length ? null : foundryFromEnv(),
    publicOrigin: process.env.LAB_PUBLIC_ORIGIN ?? null,
    privateOrigin: process.env.LAB_PRIVATE_ORIGIN ?? null,
    grafanaURL: process.env.GRAFANA_URL });
  const host = process.env.LAB_BIND === 'cluster' ? '0.0.0.0' : '127.0.0.1';
  server.listen(port, host, () => console.log(`Transport lab listening on ${host}:${port}`));
  const timer = setInterval(() => {
    const snapshot = lab.tick();
    server.investigate();
    if (bridge && !snapshot.paused) void bridge.publish(snapshot);
  }, 2000);
  server.on('close', () => clearInterval(timer));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
