import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
const template = fileURLToPath(new URL('./topology.clab.yml', import.meta.url));
const images = ['ghcr.io/nokia/srlinux:24.10.1', 'ceos:4.32.0F'];
const destination = '198.18.0.1/32';

export async function command(program, args) {
  try {
    return (await execFile(program, args, { timeout: 180000, maxBuffer: 4 * 1024 * 1024 })).stdout;
  } catch (error) {
    throw new Error(`${program} ${args.join(' ')} failed: ${error.stderr?.trim() || error.message}`, { cause: error });
  }
}

export function evaluateState(summaryText, routeText, neighborText, srlRoutes) {
  const summary = JSON.parse(summaryText);
  const routing = JSON.parse(routeText);
  const peer = summary.vrfs?.default?.peers?.['192.0.2.1'];
  const routes = routing.vrfs?.default?.routes;
  assert.ok(peer && typeof peer.peerState === 'string', 'cEOS BGP peer is missing');
  assert.ok(routes && typeof routes === 'object', 'cEOS route table is missing');
  const neighbor = neighborText.match(/session-state is ([a-z]+)/i);
  assert.ok(neighbor, 'SR Linux neighbor state is missing');
  assert.match(srlRoutes, /IPv4 unicast route table/i, 'SR Linux route table is missing');
  const route = routes[destination];
  assert.ok(route && typeof route.routeType === 'string', 'cEOS destination route is missing');
  return {
    ceosPeer: peer.peerState.toLowerCase(),
    srlPeer: neighbor[1].toLowerCase(),
    routeType: route.routeType.toLowerCase(),
    routeAction: route.routeAction,
    srlBgpRoute: /\|\s*198\.18\.0\.2\/32\s*\|\s*\d+\s*\|\s*bgp\s*\|/i.test(srlRoutes),
  };
}

export function matchesPhase(state, phase) {
  if (phase === 'healthy' || phase === 'recovered') {
    return state.ceosPeer === 'established' && state.srlPeer === 'established' &&
      state.routeType === 'bgp' && state.routeAction === 'forward' && state.srlBgpRoute;
  }
  if (phase === 'fault') {
    return state.ceosPeer !== 'established' && state.srlPeer !== 'established' &&
      state.routeType === 'static' && state.routeAction === 'drop' && !state.srlBgpRoute;
  }
  throw new Error(`Unknown phase: ${phase}`);
}

export function checkPing(output, expectReachable) {
  const match = output.match(/(\d+) packets transmitted,\s*(\d+)(?: packets)? received/i);
  assert.ok(match, 'Cannot parse cEOS ping packet counts');
  const sent = Number(match[1]);
  const received = Number(match[2]);
  assert.ok(sent > 0 && received <= sent, 'Invalid ping packet counts');
  assert.equal(received, expectReachable ? sent : 0,
    expectReachable ? 'Expected all probes to succeed' : 'Expected all probes to fail');
  return { sent, received };
}

async function waitForPhase(run, names, phase, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let state;
  let lastError;
  do {
    try {
      const [summary, routes, neighbor, srlRoutes] = await Promise.all([
        run('docker', ['exec', names.ceos, 'Cli', '-c', 'show ip bgp summary | json']),
        run('docker', ['exec', names.ceos, 'Cli', '-c', 'show ip route | json']),
        run('docker', ['exec', names.srl, 'sr_cli', 'show network-instance default protocols bgp neighbor 192.0.2.2 detail']),
        run('docker', ['exec', names.srl, 'sr_cli', 'show network-instance default route-table ipv4-unicast prefix *']),
      ]);
      state = evaluateState(summary, routes, neighbor, srlRoutes);
      lastError = undefined;
      if (matchesPhase(state, phase)) return state;
    } catch (error) {
      lastError = error;
    }
    await sleep(2000);
  } while (Date.now() < deadline);
  throw new Error(`${phase} did not converge: ${lastError?.message ?? JSON.stringify(state)}`, { cause: lastError });
}

export async function runScenario({ run = command, timeoutMs = 180000 } = {}) {
  const imageIds = {};
  for (const image of images) {
    imageIds[image] = (await run('docker', ['image', 'inspect', '--format', '{{.Id}}', image])).trim();
    assert.ok(imageIds[image], `Missing image ID for ${image}`);
  }
  const containerlabVersion = (await run('containerlab', ['version'])).trim();
  assert.ok(containerlabVersion, 'Missing Containerlab version');
  const name = `interop${randomBytes(8).toString('hex')}`;
  const names = { srl: `clab-${name}-srl`, ceos: `clab-${name}-ceos` };
  const directory = await mkdtemp(join(tmpdir(), `${name}-`));
  const topology = join(directory, 'topology.clab.yml');
  const phases = [];
  let deployAttempted = false;
  let scenarioError;
  let result;
  let cleanupError;
  try {
    const content = await readFile(template, 'utf8');
    await writeFile(topology, content.replaceAll('transportinterop', name));
    const existing = (await run('docker', ['ps', '-a', '--format', '{{.Names}}'])).split(/\r?\n/);
    assert.ok(!Object.values(names).some((node) => existing.includes(node)), 'Generated lab name already exists');
    deployAttempted = true;
    await run('containerlab', ['deploy', '-t', topology]);
    for (const phase of ['healthy', 'fault', 'recovered']) {
      if (phase === 'fault') await run('docker', ['exec', names.srl, 'ip', 'link', 'set', 'e1-1', 'down']);
      if (phase === 'recovered') await run('docker', ['exec', names.srl, 'ip', 'link', 'set', 'e1-1', 'up']);
      const state = await waitForPhase(run, names, phase, timeoutMs);
      const ping = await run('docker', ['exec', names.ceos, 'Cli', '-c', 'ping 198.18.0.1 source 198.18.0.2 repeat 3']);
      phases.push({ phase, state, ping: checkPing(ping, phase !== 'fault') });
    }
    result = { imageIds, containerlabVersion, phases };
  } catch (error) {
    scenarioError = error;
  } finally {
    if (deployAttempted) {
      try {
        await run('containerlab', ['destroy', '-t', topology, '--cleanup']);
      } catch (error) {
        cleanupError = new Error(`Lab cleanup failed; topology retained at ${topology}`, { cause: error });
      }
    }
    if (!cleanupError) await rm(directory, { recursive: true, force: true });
  }
  if (scenarioError && cleanupError) throw new AggregateError([scenarioError, cleanupError], 'Scenario and cleanup failed');
  if (scenarioError) throw scenarioError;
  if (cleanupError) throw cleanupError;
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runScenario()
    .then((report) => console.log(JSON.stringify(report, null, 2)))
    .catch((error) => { console.error(error); process.exitCode = 1; });
}
