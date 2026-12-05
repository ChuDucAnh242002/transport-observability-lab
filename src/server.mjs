import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { TransportLab } from './simulator.mjs';
import { AgentBridge } from './di-agent.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const publicDir = new URL('../public/', import.meta.url);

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

export function createLabServer({ lab = new TransportLab(), bridge = null } = {}) {
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-security-policy', "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('x-content-type-options', 'nosniff');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && assets.has(url.pathname)) {
        const [file, type] = assets.get(url.pathname);
        const content = await readFile(new URL(file, publicDir));
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
        res.end(content);
      } else if (req.method === 'GET' && url.pathname === '/api/state') {
        json(res, 200, { ...lab.snapshot(), bridge: bridge?.status ?? { enabled: false, state: 'disabled' } });
      } else if (req.method === 'GET' && url.pathname === '/api/insights') {
        if (!bridge) return json(res, 503, { error: 'di-agent bridge is disabled' });
        try {
          json(res, 200, await bridge.insights());
        } catch (error) {
          json(res, 502, { error: `di-agent insights unavailable: ${error.message}` });
        }
      } else if (req.method === 'POST' && ['/api/scenario', '/api/pause', '/api/apply', '/api/reset'].includes(url.pathname)) {
        const origin = req.headers.origin;
        if ((origin && origin !== `http://${req.headers.host}`) || req.headers['sec-fetch-site'] === 'cross-site') {
          return json(res, 403, { error: 'Cross-origin requests are not allowed' });
        }
        const input = await body(req);
        if (url.pathname === '/api/scenario') lab.setScenario(input.scenario);
        if (url.pathname === '/api/pause') lab.setPaused(input.paused);
        if (url.pathname === '/api/apply') lab.apply();
        if (url.pathname === '/api/reset') lab.reset();
        json(res, 200, lab.snapshot());
      } else {
        json(res, 404, { error: 'Not found' });
      }
    } catch (error) {
      json(res, 400, { error: error.message });
    }
  });
  return server;
}

async function main() {
  const port = Number(process.env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
  const lab = new TransportLab();
  const bridge = process.env.DI_AGENT_URL ? new AgentBridge(process.env.DI_AGENT_URL, process.env.DI_AGENT_NODE_ID) : null;
  const server = createLabServer({ lab, bridge });
  server.listen(port, '127.0.0.1', () => console.log(`Transport lab: http://127.0.0.1:${port}`));
  const timer = setInterval(() => {
    const snapshot = lab.tick();
    if (bridge && !snapshot.paused) void bridge.publish(snapshot);
  }, 2000);
  server.on('close', () => clearInterval(timer));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
