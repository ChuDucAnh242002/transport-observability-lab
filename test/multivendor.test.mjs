import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPing, evaluateState, matchesPhase, runScenario } from '../network-lab/multivendor/experiment.mjs';

function outputs(fault = false) {
  const peerState = fault ? 'Idle' : 'Established';
  return [
    JSON.stringify({ vrfs: { default: { peers: { '192.0.2.1': { peerState } } } } }),
    JSON.stringify({ vrfs: { default: { routes: {
      '198.18.0.1/32': { routeType: fault ? 'static' : 'bgp', routeAction: fault ? 'drop' : 'forward' },
    } } } }),
    `Admin-state is enable, session-state is ${peerState.toLowerCase()}`,
    'IPv4 unicast route table of network instance default\n' +
      (fault ? '' : '| 198.18.0.2/32 | 0 | bgp | bgp_mgr |'),
  ];
}

test('interop evidence requires both peers, reciprocal BGP routes and safe discard on failure', () => {
  const healthy = evaluateState(...outputs());
  const fault = evaluateState(...outputs(true));
  assert.equal(matchesPhase(healthy, 'healthy'), true);
  assert.equal(matchesPhase(fault, 'fault'), true);
  assert.equal(matchesPhase({ ...fault, routeAction: 'forward' }, 'fault'), false);
  assert.equal(matchesPhase({ ...healthy, srlBgpRoute: false }, 'healthy'), false);
  assert.throws(() => evaluateState('{}', ...outputs().slice(1)), /BGP peer is missing/);
  assert.throws(() => evaluateState(...outputs().slice(0, 3), 'CLI error'), /route table is missing/);
  assert.deepEqual(checkPing('3 packets transmitted, 3 received', true), { sent: 3, received: 3 });
  assert.deepEqual(checkPing('3 packets transmitted, 0 received', false), { sent: 3, received: 0 });
  assert.throws(() => checkPing('3 packets transmitted, 1 received', false), /all probes to fail/);
});

test('interop runner checks each phase and cleans up even when the probe fails', async () => {
  function fakeRun(failProbe = false) {
    const calls = [];
    let phase = 'healthy';
    const run = async (program, args) => {
      calls.push([program, ...args]);
      if (program === 'containerlab') return args[0] === 'version' ? 'test-version' : '';
      if (args[0] === 'image') return 'sha256:test-image';
      if (args[0] === 'ps') return '';
      if (args[0] !== 'exec') throw new Error(`unexpected command ${args.join(' ')}`);
      if (args[2] === 'ip') {
        phase = args.at(-1) === 'down' ? 'fault' : 'recovered';
        return '';
      }
      const state = outputs(phase === 'fault');
      const command = args.at(-1);
      if (command.includes('show ip bgp summary')) return state[0];
      if (command.includes('show ip route')) return state[1];
      if (command.includes('protocols bgp neighbor')) return state[2];
      if (command.includes('route-table ipv4-unicast')) return state[3];
      if (command.startsWith('ping')) {
        return `3 packets transmitted, ${failProbe || phase === 'fault' ? 0 : 3} received`;
      }
      throw new Error(`unexpected exec ${args.join(' ')}`);
    };
    return { run, calls };
  }

  const success = fakeRun();
  const report = await runScenario({ run: success.run });
  assert.deepEqual(report.phases.map((phase) => phase.phase), ['healthy', 'fault', 'recovered']);
  assert.deepEqual(report.phases.map((phase) => phase.ping.received), [3, 0, 3]);
  assert.ok(success.calls.some((call) => call[0] === 'containerlab' && call[1] === 'destroy'));

  const failure = fakeRun(true);
  await assert.rejects(runScenario({ run: failure.run }), /Expected all probes to succeed/);
  assert.ok(failure.calls.some((call) => call[0] === 'containerlab' && call[1] === 'destroy'));
});
