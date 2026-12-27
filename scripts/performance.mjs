import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { TransportLab } from '../src/simulator.mjs';
import { createLabServer } from '../src/server.mjs';
import { createDistributedService } from '../src/distributed-service.mjs';

const mode = process.argv[2];
const args = process.argv.slice(3);
const usage = 'Usage: node scripts/performance.mjs load|soak [--seconds=N] [--rates=N,...] [--cycle-seconds=N]';

function options() {
  if (!['load', 'soak'].includes(mode) || args.some((arg) => !/^--(seconds|rates|cycle-seconds)=[0-9,]+$/.test(arg))) throw new Error(usage);
  const parsed = Object.fromEntries(args.map((arg) => arg.slice(2).split('=')));
  if (new Set(args.map((arg) => arg.split('=')[0])).size !== args.length) throw new Error(usage);
  const seconds = Number(parsed.seconds ?? (mode === 'load' ? 300 : 3600));
  const rates = (parsed.rates ?? (mode === 'load' ? '1,5,10,25' : '5')).split(',').map(Number);
  const cycleSeconds = Number(parsed['cycle-seconds'] ?? 300);
  if (!Number.isInteger(seconds) || seconds < 20 || seconds > 28800 ||
      rates.some((rate) => !Number.isInteger(rate) || rate < 1 || rate > 100) ||
      (mode === 'soak' && rates.length !== 1) || !Number.isInteger(cycleSeconds) || cycleSeconds < 20 || cycleSeconds > 3600 ||
      (mode === 'load' && parsed['cycle-seconds'] !== undefined)) {
    throw new Error('Seconds must be 20–28800, rates 1–100 (one for soak), and soak cycle-seconds 20–3600; values must be integers.');
  }
  return { seconds, rates, cycleSeconds };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

function post(base, path, body) {
  return request(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function makeLab() {
  const lab = new TransportLab();
  const urls = {};
  const dashboard = createLabServer({ lab, distributedURLs: urls });
  const servers = [dashboard];
  const collectors = [];
  const collections = new Set();
  let published = 0;
  try {
    const base = await listen(dashboard);
    for (const domain of ['optical', 'microwave', 'ip']) {
      const node = `performance-${domain}`;
      const service = createDistributedService({
        domain, node, pod: `performance-${domain}`, scenarioURL: `${base}/api/domain-scenario`,
        agent: { request: async (path) => {
          if (path === '/ingest-sample') { published++; return new Response('{}'); }
          if (path === '/state') return Response.json({ owner: node });
          if (path === '/candidates?status=all') return Response.json([]);
          throw new Error(`Unexpected mock agent request: ${path}`);
        } },
      });
      servers.push(service.server);
      urls[domain] = await listen(service.server);
      collectors.push(service);
    }
    await Promise.all(collectors.map((service) => service.collect()));
    const timer = setInterval(() => {
      lab.tick();
      dashboard.investigate();
      for (const service of collectors) {
        const pending = service.collect().finally(() => collections.delete(pending));
        collections.add(pending);
      }
    }, 2000);
    return { base, urls, getPublished: () => published, stop: async () => {
      clearInterval(timer);
      await Promise.all(collections);
      await Promise.all(servers.map(close));
    } };
  } catch (error) {
    await Promise.all(servers.filter((server) => server.listening).map(close));
    throw error;
  }
}

async function faultCycle(base) {
  await post(base, '/api/reset', {});
  await post(base, '/api/link-condition', { id: 'fiber-backhaul', condition: 'degraded' });
  const deadline = performance.now() + 18000;
  let sawVerification = false;
  while (performance.now() < deadline) {
    const state = await request(`${base}/api/state`);
    const site = state.sites['site-1'];
    if (site.workflow.status === 'verifying') sawVerification = true;
    if (site.workflow.status === 'completed') {
      if (!sawVerification || site.route !== 'B' || state.sites['site-2'].route !== 'A' ||
          !state.events.some((event) => event.site === 'site-1' && event.samples === 3)) {
        throw new Error('Fault cycle produced an incorrect failover or verification trace');
      }
      await post(base, '/api/reset', {});
      const recovered = await request(`${base}/api/state`);
      if (recovered.sites['site-1'].route !== 'A' || recovered.sites['site-2'].route !== 'A') {
        throw new Error('Fault cycle did not recover to route A');
      }
      return;
    }
    if (site.workflow.status === 'rolled-back' || site.workflow.status === 'blocked') {
      throw new Error(`Fault cycle ${site.workflow.status}: ${site.workflow.reason}`);
    }
    await sleep(250);
  }
  throw new Error('Fault cycle timed out before completing');
}

async function runStage(lab, { rate, seconds, endpoint, cycleSeconds }) {
  const started = performance.now();
  const cpu = process.cpuUsage();
  const initialMemory = process.memoryUsage();
  const initialPublished = lab.getPublished();
  const failures = [];
  const latencyBuckets = new Uint32Array(3002);
  let successful = 0;
  let sent = 0;
  let missed = 0;
  let cycles = 0;
  let monitoring = false;
  let monitored = 0;
  let maxObservationAgeMs = 0;
  let lastCycle = 0;
  let lastResourceSample = started;
  const memorySamples = [{ elapsedSeconds: 0, rssBytes: initialMemory.rss }];
  let cyclePromise = null;
  const inFlight = new Set();
  const monitorPromises = new Set();
  const maxStoredFailures = 20;
  let failureCount = 0;
  function fail(error) {
    failureCount++;
    if (failures.length < maxStoredFailures) failures.push(error.message);
  }
  function launch() {
    if (inFlight.size >= 100) { missed++; return; }
    sent++;
    const at = performance.now();
    const pending = request(`${lab.base}${endpoint}`).then((data) => {
      if (endpoint === '/api/distributed-domains' &&
          Object.values(data).some((item) => !item.ok || item.data?.status?.state !== 'connected')) {
        throw new Error('Distributed domain is not connected');
      }
      latencyBuckets[Math.min(3001, Math.ceil(performance.now() - at))]++;
      successful++;
    }).catch(fail).finally(() => inFlight.delete(pending));
    inFlight.add(pending);
  }
  async function monitor() {
    if (monitoring) return;
    monitoring = true;
    try {
      for (const [domain, url] of Object.entries(lab.urls)) {
        const observation = await request(`${url}/observation`);
        const age = Date.now() - observation.current?.at;
        if (observation.status.state !== 'connected' || !observation.current ||
            age < 0 || age > 10000) {
          throw new Error(`${domain} telemetry is missing, stale, or publication failed`);
        }
        maxObservationAgeMs = Math.max(maxObservationAgeMs, age);
      }
      const state = await request(`${lab.base}/api/state`);
      if (!state.sites['site-1'].fresh || !state.sites['site-2'].fresh) throw new Error('Dashboard telemetry is stale');
      monitored++;
      if (performance.now() - lastResourceSample >= 60000) {
        lastResourceSample = performance.now();
        memorySamples.push({ elapsedSeconds: (lastResourceSample - started) / 1000, rssBytes: process.memoryUsage().rss });
      }
    } catch (error) { fail(error); } finally { monitoring = false; }
  }
  const monitorTimer = setInterval(() => {
    const pending = monitor().finally(() => monitorPromises.delete(pending));
    monitorPromises.add(pending);
  }, 2000);
  try {
    await monitor();
    const total = rate * seconds;
    for (let index = 0; index < total; index++) {
      const scheduled = started + index * 1000 / rate;
      const wait = scheduled - performance.now();
      if (wait > 0) await sleep(wait);
      if (performance.now() - scheduled > 1000) missed++;
      else launch();
      if (!cyclePromise && (cycles === 0 || (mode === 'soak' && performance.now() - lastCycle >= cycleSeconds * 1000 &&
          performance.now() - started < (seconds - 20) * 1000))) {
        lastCycle = performance.now();
        cyclePromise = faultCycle(lab.base).then(() => { cycles++; }).catch(fail);
      }
      if (cyclePromise && cycles > 0 && mode === 'soak' && performance.now() - lastCycle >= cycleSeconds * 1000) cyclePromise = null;
    }
    const remaining = started + seconds * 1000 - performance.now();
    if (remaining > 0) await sleep(remaining);
  } finally {
    clearInterval(monitorTimer);
    await Promise.all([...inFlight, ...monitorPromises]);
    if (cyclePromise) await cyclePromise;
  }
  const elapsedSeconds = (performance.now() - started) / 1000;
  const p95Rank = Math.ceil(successful * 0.95);
  let cumulative = 0;
  let p95Ms = null;
  for (let ms = 0; ms < latencyBuckets.length && successful; ms++) {
    cumulative += latencyBuckets[ms];
    if (cumulative >= p95Rank) { p95Ms = ms; break; }
  }
  const cpuUsed = process.cpuUsage(cpu);
  memorySamples.push({ elapsedSeconds, rssBytes: process.memoryUsage().rss });
  const report = {
    endpoint, targetRatePerSecond: rate, plannedSeconds: seconds, elapsedSeconds,
    scheduled: rate * seconds, sent, missed, successful, failureCount, failures,
    p95Ms, completedFaultCycles: cycles, publishedSamples: lab.getPublished() - initialPublished,
    successfulTelemetryChecks: monitored, maxObservationAgeMs, memorySamples,
    memoryRssStartBytes: initialMemory.rss, memoryRssEndBytes: process.memoryUsage().rss,
    cpuUserMs: cpuUsed.user / 1000, cpuSystemMs: cpuUsed.system / 1000,
  };
  console.log(JSON.stringify(report));
  if (missed || failureCount || cycles < 1 || !successful || p95Ms > 1000 ||
      lab.getPublished() <= initialPublished) throw new Error('Stage failed its correctness, freshness, delivery, or p95 <= 1000 ms target');
}

async function main() {
  const { seconds, rates, cycleSeconds } = options();
  console.log(JSON.stringify({
    mode, seconds, rates, cycleSeconds, host: '127.0.0.1', simulatedTelemetry: true, agent: 'in-process mock',
    resourceScope: 'entire Node process including generator and mock collectors',
    p95TargetMs: 1000, freshnessLimitMs: 10000,
  }));
  const lab = await makeLab();
  try {
    const endpoints = mode === 'load' ? ['/api/state', '/api/distributed-domains'] : ['/api/distributed-domains'];
    for (const endpoint of endpoints) {
      for (const rate of rates) await runStage(lab, { endpoint, rate, seconds, cycleSeconds });
    }
  } finally {
    await lab.stop();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
