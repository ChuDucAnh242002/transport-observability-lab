import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createLabServer } from '../src/server.mjs';

test('HTTP API exposes simulation and blocks cross-origin or invalid control requests', async (t) => {
  const server = createLabServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = await fetch(`${base}/api/state`);
  assert.equal((await get.json()).route, 'A');
  const post = (path, body, origin) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await post('/api/scenario', { scenario: 'degraded' }, 'http://example.com')).status, 403);
  assert.equal((await post('/api/scenario', { scenario: 'invalid' })).status, 400);
  assert.equal((await post('/api/scenario', { scenario: 'degraded' })).status, 200);
  assert.equal((await post('/api/apply', {})).status, 200);
  assert.equal((await (await fetch(`${base}/api/state`)).json()).route, 'B');
  assert.equal((await fetch(`${base}/api/insights`)).status, 503);
  assert.equal((await fetch(`${base}/api/domains`)).status, 503);
  assert.equal((await fetch(`${base}/`)).status, 200);
});

test('domain proxy forwards observations and reports upstream failures', async (t) => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/domains') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ provenance: 'synthetic' }));
    } else {
      res.writeHead(503);
      res.end();
    }
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const server = createLabServer({ domainURL: `http://127.0.0.1:${upstream.address().port}` });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await (await fetch(`${base}/api/domains`)).json(), { provenance: 'synthetic' });
  const response = await fetch(`${base}/api/domain-insights`);
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /HTTP 503/);
});

test('HTTPS deployment accepts only its configured origin and publishes its Grafana link', async (t) => {
  const publicOrigin = 'https://192.0.2.1:9445';
  const grafanaURL = 'https://192.0.2.1:9446/d/transport-lab/transport-telemetry';
  const server = createLabServer({ publicOrigin, grafanaURL });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (origin, headers = {}) => fetch(`${base}/api/scenario`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers },
    body: JSON.stringify({ scenario: 'degraded' }),
  });
  assert.equal((await post(publicOrigin)).status, 200);
  assert.equal((await post(base)).status, 403);
  assert.equal((await post('https://attacker.example', { 'x-forwarded-host': 'attacker.example', 'x-forwarded-proto': 'https' })).status, 403);
  assert.equal((await post(publicOrigin, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await (await fetch(`${base}/api/state`)).json()).grafanaURL, grafanaURL);
});

test('public URL configuration rejects unsafe or ambiguous values before listening', () => {
  for (const publicOrigin of ['http://192.0.2.1:9445', 'https://192.0.2.1:9445/', 'https://user:password@192.0.2.1:9445']) {
    assert.throws(() => createLabServer({ publicOrigin }), /LAB_PUBLIC_ORIGIN/);
  }
  for (const grafanaURL of ['javascript:alert(1)', 'https://user:password@example.com/']) {
    assert.throws(() => createLabServer({ grafanaURL }), /GRAFANA_URL/);
  }
});

test('built frontend assets are served with narrow tile access and missing assets return 404', async (t) => {
  const server = createLabServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${base}/`);
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /img-src 'self' https:\/\/tile\.openstreetmap\.org/);
  assert.match(csp, /script-src 'self'/);
  const html = await response.text();
  const paths = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
  assert.ok(paths.some((path) => path.endsWith('.js')));
  assert.ok(paths.some((path) => path.endsWith('.css')));
  for (const path of paths) assert.equal((await fetch(base + path)).status, 200);
  assert.equal((await fetch(`${base}/assets/not-found.js`)).status, 404);
  assert.equal((await fetch(`${base}/assets/%2e%2e/package.json`)).status, 404);
});
