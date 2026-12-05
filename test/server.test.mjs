import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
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
  assert.equal((await fetch(`${base}/`)).status, 200);
});
