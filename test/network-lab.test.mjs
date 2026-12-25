import test from 'node:test';
import assert from 'node:assert/strict';
import { assess, assertOwned, parsePing, publishProbe, runExperiment } from '../network-lab/experiment.mjs';

test('parses real ping summary and refuses incomplete measurements', () => {
  const sample = '20 packets transmitted, 16 received, 20% packet loss, time 1900ms\nrtt min/avg/max/mdev = 60.100/61.250/62.000/0.200 ms\n';
  assert.deepEqual(parsePing(sample), { sent: 20, received: 16, loss: 0.2, rttMs: 61.25 });
  assert.deepEqual(parsePing('20 packets transmitted, 0 received, 100% packet loss'), { sent: 20, received: 0, loss: 1, rttMs: null });
  assert.throws(() => parsePing('20 packets transmitted, 10 received'), /without average RTT/);
  assert.throws(() => parsePing('unknown'), /packet counts/);
});

test('recommendation requires a degraded active path and two better backup measurements', () => {
  assert.equal(assess({ loss: 0.2, rttMs: 60 }, { loss: 0, rttMs: 1 }).eligible, true);
  assert.equal(assess({ loss: 0, rttMs: 10 }, { loss: 0, rttMs: 1 }).eligible, false);
  assert.equal(assess({ loss: 0.2, rttMs: 60 }, { loss: 0.2, rttMs: 1 }).eligible, false);
  assert.equal(assess({ loss: 1, rttMs: null }, { loss: 0, rttMs: 1 }).eligible, false);
});

test('refuses to operate on a container without the expected ownership label', async () => {
  await assert.rejects(assertOwned(async () => 'different\n'), /not the expected isolated lab/);
  let checked = 0;
  await assertOwned(async () => { checked++; return 'isolated-network-demo\n'; });
  assert.equal(checked, 2);
});

test('packet probe forwards measured samples and omits unavailable RTT', async () => {
  const sent = [];
  const agent = { request: async (_, options) => sent.push(JSON.parse(options.body)) };
  await publishProbe(agent, 'node-x', 'A', { loss: 0.25, rttMs: 80 }, 100000);
  await publishProbe(agent, 'node-x', 'B', { loss: 1, rttMs: null }, 102000);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map((s) => s.subject), ['link:packet-a', 'link:packet-a', 'link:packet-b']);
  assert.deepEqual(sent.map((s) => s.value), [0.25, 80, 1]);
});

test('experiment probes one destination on both paths and cleans up each scenario', async () => {
  function fakeNetwork() {
    const state = { route: 'A', faults: new Set(), probes: [] };
    const run = async (args) => {
      if (args[0] === 'inspect') return 'isolated-network-demo\n';
      assert.equal(args[0], 'exec');
      assert.equal(args[1], 'clab-transportobs-site');
      const command = args[2];
      if (command === 'ip' && args[3] === '-4') {
        const iface = state.route === 'A' ? 'eth1' : 'eth2';
        const gateway = state.route === 'A' ? '10.77.1.2' : '10.77.2.2';
        return `10.77.0.2 via ${gateway} dev ${iface}\n`;
      }
      if (command === 'ip' && args[3] === 'route') {
        state.route = args.at(-1) === 'eth1' ? 'A' : 'B';
        return '';
      }
      if (command === 'tc') {
        const iface = args[6];
        const path = iface === 'eth1' ? 'A' : 'B';
        if (args.includes('netem')) state.faults.add(path);
        else state.faults.delete(path);
        return '';
      }
      if (command === 'ping') {
        const path = state.route;
        const degraded = state.faults.has(path);
        state.probes.push({ path, destination: args.at(-1) });
        const received = degraded ? 10 : 20;
        const rtt = degraded ? 101 : 1;
        return `20 packets transmitted, ${received} received, ${degraded ? 50 : 0}% packet loss, time 1900ms\n` +
          `rtt min/avg/max/mdev = ${rtt}.000/${rtt}.000/${rtt}.000/0.000 ms\n`;
      }
      throw new Error(`Unexpected fake network command: ${args.join(' ')}`);
    };
    return { state, run };
  }

  for (const [scenario, verdict, expectedPaths] of [
    ['healthy', 'remain', ['A', 'B']],
    ['failover', 'keep', ['A', 'B', 'B']],
    ['rollback', 'rollback', ['A', 'B', 'B']],
  ]) {
    const { state, run } = fakeNetwork();
    const result = await runExperiment({ scenario, run });
    assert.equal(result.verdict, verdict, scenario);
    assert.deepEqual(state.probes.map((probe) => probe.path), expectedPaths, scenario);
    assert.ok(state.probes.every((probe) => probe.destination === '10.77.0.2'), scenario);
    assert.equal(state.route, 'A', `${scenario} restores route A`);
    assert.deepEqual([...state.faults], [], `${scenario} removes injected faults`);
  }
});
