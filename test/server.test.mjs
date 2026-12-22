import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createLabServer } from '../src/server.mjs';

test('HTTP API exposes simulation and blocks cross-origin or invalid control requests', async (t) => {
  const server = createLabServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = await fetch(`${base}/api/state`);
  const initial = await get.json();
  assert.equal(initial.route, 'A');
  assert.equal(initial.services.length, 2);
  assert.equal(initial.services[0].links[2], 'fiber-backhaul');
  const post = (path, body, origin) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await post('/api/scenario', { scenario: 'degraded' }, 'http://example.com')).status, 403);
  assert.equal((await post('/api/scenario', { scenario: 'invalid' })).status, 400);
  assert.equal((await post('/api/scenario', { scenario: 'degraded' })).status, 200);
  assert.equal((await post('/api/apply', {})).status, 200);
  const switched = await (await fetch(`${base}/api/state`)).json();
  assert.equal(switched.route, 'B');
  assert.equal(switched.services[0].links[2], 'microwave-backhaul');
  assert.equal((await fetch(`${base}/api/insights`)).status, 503);
  assert.equal((await fetch(`${base}/api/domains`)).status, 503);
  assert.equal((await fetch(`${base}/`)).status, 200);
});

test('link condition API validates input, enforces origin, and exposes independent faults', async (t) => {
  const server = createLabServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, origin) => fetch(`${base}/api/link-condition`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await post({ id: 'fiber-backhaul', condition: 'degraded' }, 'http://example.com')).status, 403);
  assert.equal((await post({ id: 'site-interconnect', condition: 'degraded' })).status, 400);
  assert.equal((await post({ id: 'fiber-backhaul', condition: 'broken' })).status, 400);
  assert.equal((await post({ id: 'fiber-backhaul', condition: 'degraded' })).status, 200);
  const response = await post({ id: 'site-2-fiber-backhaul', condition: 'unavailable' });
  const state = await response.json();
  assert.equal(state.faults['fiber-backhaul'], 'degraded');
  assert.equal(state.domainSample.links['site-2-fiber-backhaul'].available, 0);
  assert.equal(state.route, 'A');
});

test('timing condition API validates source controls and exposes uncertain disagreement', async (t) => {
  const server = createLabServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, origin) => fetch(`${base}/api/timing-condition`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await post({ site: 'site-1', source: 'gnss', condition: 'degraded' }, 'http://example.com')).status, 403);
  assert.equal((await post({ site: 'unknown', source: 'gnss', condition: 'degraded' })).status, 400);
  assert.equal((await post({ site: 'site-1', source: 'gnss', condition: 'spoofed' })).status, 400);
  const response = await post({ site: 'site-1', source: 'comparison', condition: 'disagreement' });
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(state.synchronization['site-1'].anomaly.status, 'uncertain');
  assert.equal(state.services[0].status, 'at-risk');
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

test('public deployment can explicitly allow a private loopback port-forward', async (t) => {
  const publicOrigin = 'https://192.0.2.1:9445';
  const privateOrigin = 'http://127.0.0.1:8787';
  const server = createLabServer({ publicOrigin, privateOrigin });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (origin, extra = {}) => fetch(`${base}/api/scenario`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin, ...extra },
    body: JSON.stringify({ scenario: 'degraded' }),
  });
  assert.equal((await post(privateOrigin)).status, 200);
  assert.equal((await post(privateOrigin, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post('http://127.0.0.1:8788')).status, 403);
  assert.equal((await (await fetch(`${base}/api/state`)).json()).ai.privateOrigin, privateOrigin);
});

test('public URL configuration rejects unsafe or ambiguous values before listening', () => {
  for (const publicOrigin of ['http://192.0.2.1:9445', 'https://192.0.2.1:9445/', 'https://user:password@192.0.2.1:9445']) {
    assert.throws(() => createLabServer({ publicOrigin }), /LAB_PUBLIC_ORIGIN/);
  }
  for (const grafanaURL of ['javascript:alert(1)', 'https://user:password@example.com/']) {
    assert.throws(() => createLabServer({ grafanaURL }), /GRAFANA_URL/);
  }
  for (const privateOrigin of ['http://localhost:8787', 'https://127.0.0.1:8787', 'http://127.0.0.1:8787/', 'http://user:password@127.0.0.1:8787']) {
    assert.throws(() => createLabServer({ publicOrigin: 'https://192.0.2.1:9445', privateOrigin }), /LAB_PRIVATE_ORIGIN/);
  }
  assert.throws(() => createLabServer({ privateOrigin: 'http://127.0.0.1:8787' }), /LAB_PRIVATE_ORIGIN/);
});

test('dashboard starts and reports unavailable Foundry when credentials are incomplete', async (t) => {
  const reservation = http.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const env = { ...process.env, PORT: String(port), AZURE_FOUNDRY_ENDPOINT: 'https://example.openai.azure.com' };
  delete env.AZURE_FOUNDRY_DEPLOYMENT;
  delete env.AZURE_FOUNDRY_API_KEY;
  delete env.LAB_PUBLIC_ORIGIN;
  delete env.LAB_PRIVATE_ORIGIN;
  const child = spawn(process.execPath, ['src/server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => { errors += text; });
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const [output] = await Promise.race([
    once(child.stdout, 'data'),
    once(child, 'exit').then(([code]) => { throw new Error(`Dashboard exited early: ${code}; ${errors}`); }),
  ]);
  assert.match(output.toString(), /Transport lab listening/);
  const state = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json();
  assert.equal(state.ai.enabled, false);
  assert.match(errors, /AZURE_FOUNDRY_DEPLOYMENT, AZURE_FOUNDRY_API_KEY/);
});

test('built frontend assets are served with narrow tile access and missing assets return 404', async (t) => {
  const server = createLabServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(`${base}/`);
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /img-src 'self' https:\/\/tile\.openstreetmap\.org https:\/\/a\.tile\.opentopomap\.org/);
  assert.match(csp, /script-src 'self'/);
  const html = await response.text();
  const paths = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
  assert.ok(paths.some((path) => path.endsWith('.js')));
  assert.ok(paths.some((path) => path.endsWith('.css')));
  for (const path of paths) assert.equal((await fetch(base + path)).status, 200);
  assert.equal((await fetch(`${base}/assets/not-found.js`)).status, 404);
  assert.equal((await fetch(`${base}/assets/%2e%2e/package.json`)).status, 404);
});
